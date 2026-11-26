import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  deriveSolanaPoolAddresses,
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthPrizeTreasuryAddress,
  getSolanaPrizeTreasuryAddress,
  isValidPayoutChain,
  isValidSolanaSignature,
  isValidTopicType,
  normalizeEthTxHash,
  parseTopicKey,
  sanitizePoolLabel,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";
import {
  verifyEthUsdcDeposit,
  verifySolanaUsdcDeposit,
} from "@/lib/prize-pools/verify-usdc";
import { recordVerifiedDonation } from "@/lib/prize-pools/service";

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`pool-donate:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  let body: {
    topicType?: string;
    topicKey?: string;
    label?: string;
    chain?: string;
    txHash?: string;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const rawType = typeof body.topicType === "string" ? body.topicType.trim().toLowerCase() : "";
  const rawKey = typeof body.topicKey === "string" ? body.topicKey.trim() : "";
  const rawChain = typeof body.chain === "string" ? body.chain.trim().toLowerCase() : "";
  const rawTxHash = typeof body.txHash === "string" ? body.txHash.trim() : "";

  if (!isValidTopicType(rawType)) {
    return NextResponse.json({ error: "Invalid topicType." }, { status: 400 });
  }
  const topicKey = parseTopicKey(rawType, rawKey);
  if (!topicKey) {
    return NextResponse.json({ error: "Invalid topicKey." }, { status: 400 });
  }
  if (!isValidPayoutChain(rawChain)) {
    return NextResponse.json(
      { error: "chain must be 'solana' or 'ethereum'." },
      { status: 400 }
    );
  }

  // Canonicalize & strictly validate txHash before any DB query (PB-01)
  let canonicalTxHash: string;
  if (rawChain === "ethereum") {
    const normalized = normalizeEthTxHash(rawTxHash);
    if (!normalized) {
      return NextResponse.json(
        { error: "Invalid Ethereum transaction hash format." },
        { status: 400 }
      );
    }
    canonicalTxHash = normalized;
  } else {
    if (!isValidSolanaSignature(rawTxHash)) {
      return NextResponse.json(
        { error: "Invalid Solana transaction signature format." },
        { status: 400 }
      );
    }
    canonicalTxHash = rawTxHash;
  }

  const existingTx = await prisma.prizePoolDonation.findUnique({
    where: { txHash: canonicalTxHash },
    select: { id: true },
  });
  if (existingTx) {
    return NextResponse.json(
      { error: "This transaction has already been credited to a prize pool." },
      { status: 409 }
    );
  }

  const sanitizedLabel = sanitizePoolLabel(body.label, topicKey);

  // Read-only lookup BEFORE on-chain verification so unverified requests cannot create PrizePool rows
  const existingPool = await prisma.prizePool.findUnique({
    where: { topicType_topicKey: { topicType: rawType, topicKey } },
    select: {
      solanaReserveAddress: true,
      ethVaultAddress: true,
    },
  });

  // Verify USDC transfer strictly on-chain before creating/crediting the prize pool
  let verified;
  if (rawChain === "solana") {
    const derivedSol = deriveSolanaPoolAddresses(rawType, topicKey);
    const expectedOwner =
      existingPool?.solanaReserveAddress ||
      derivedSol.reserveAuthorityPda ||
      getSolanaPrizeTreasuryAddress();
    verified = await verifySolanaUsdcDeposit({
      txSignature: canonicalTxHash,
      expectedRecipientOwner: expectedOwner,
      expectedRecipientAta: derivedSol.reserveUsdcAta,
      usdcMint: SOLANA_USDC_MINT,
      expectedPoolMemo: `comment-protocol:pool:${rawType}:${topicKey}`,
    });
  } else {
    const expectedEthRecipient =
      existingPool?.ethVaultAddress || getEthPrizeTreasuryAddress();
    if (!expectedEthRecipient) {
      return NextResponse.json(
        { error: "Ethereum USDC donations are not enabled yet." },
        { status: 503 }
      );
    }
    verified = await verifyEthUsdcDeposit({
      txHash: canonicalTxHash,
      expectedRecipientAddress: expectedEthRecipient,
      usdcContract: ETH_USDC_ADDRESS,
      chainId: ETH_PRIZE_CHAIN_ID,
    });
  }

  if (!verified.ok) {
    return NextResponse.json({ error: verified.error }, { status: 400 });
  }

  const user = await getAuthedDbUser(req.headers.get("authorization")).catch(
    () => null
  );

  try {
    const { donation, pool: updatedPool } = await recordVerifiedDonation({
      topicType: rawType,
      topicKey,
      label: sanitizedLabel,
      chain: rawChain,
      txHash: verified.normalizedTxHash,
      donorAddress: verified.donorAddress,
      amountMicroUsdc: verified.amountMicroUsdc,
      userId: user?.id ?? null,
    });

    const totalBalance =
      updatedPool.solanaBalanceMicroUsdc + updatedPool.ethBalanceMicroUsdc;

    return NextResponse.json({
      ok: true,
      donation: {
        id: donation.id,
        chain: donation.chain,
        txHash: donation.txHash,
        donorAddress: donation.donorAddress,
        amountMicroUsdc: donation.amountMicroUsdc.toString(),
        verifiedOnChain: donation.verifiedOnChain,
      },
      pool: {
        id: updatedPool.id,
        solanaBalanceMicroUsdc: updatedPool.solanaBalanceMicroUsdc.toString(),
        ethBalanceMicroUsdc: updatedPool.ethBalanceMicroUsdc.toString(),
        totalBalanceMicroUsdc: totalBalance.toString(),
      },
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return NextResponse.json(
        { error: "This transaction has already been credited to a prize pool." },
        { status: 409 }
      );
    }
    console.error("[api/pools/donate] error:", err);
    return NextResponse.json(
      { error: "Failed to record verified donation." },
      { status: 500 }
    );
  }
}
