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
  isValidTopicType,
  normalizeTopicKey,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";
import {
  verifyEthUsdcDeposit,
  verifySolanaUsdcDeposit,
} from "@/lib/prize-pools/verify-usdc";
import {
  DuplicateDepositTxError,
  ensurePrizePool,
  isDepositTxAlreadyUsed,
  recordVerifiedDonation,
  verifyUserOwnsDepositWallet,
} from "@/lib/prize-pools/service";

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

  const rawType = (body.topicType ?? "").trim().toLowerCase();
  const rawKey = (body.topicKey ?? "").trim();
  const rawChain = (body.chain ?? "").trim().toLowerCase();
  const rawTxHash = (body.txHash ?? "").trim();

  if (!isValidTopicType(rawType)) {
    return NextResponse.json({ error: "Invalid topicType." }, { status: 400 });
  }
  if (!rawKey || rawKey.length > 256) {
    return NextResponse.json({ error: "Invalid topicKey." }, { status: 400 });
  }
  if (!isValidPayoutChain(rawChain)) {
    return NextResponse.json(
      { error: "chain must be 'solana' or 'ethereum'." },
      { status: 400 }
    );
  }
  const txHash = rawChain === "ethereum" ? rawTxHash.toLowerCase() : rawTxHash;
  if (!txHash || txHash.length > 140) {
    return NextResponse.json({ error: "Missing or invalid txHash." }, { status: 400 });
  }

  if (await isDepositTxAlreadyUsed(prisma, txHash)) {
    return NextResponse.json(
      { error: "This transaction has already been credited." },
      { status: 409 }
    );
  }

  const topicKey = normalizeTopicKey(rawType, rawKey);
  const pool = await ensurePrizePool(rawType, topicKey, body.label);

  // Verify USDC transfer strictly on-chain before crediting the prize pool
  let verified;
  if (rawChain === "solana") {
    const derivedSol = deriveSolanaPoolAddresses(rawType, topicKey);
    const expectedOwner = pool.solanaSplitterPda
      ? pool.solanaReserveAddress ||
        derivedSol.reserveAuthorityPda ||
        getSolanaPrizeTreasuryAddress()
      : getSolanaPrizeTreasuryAddress();
    verified = await verifySolanaUsdcDeposit({
      txSignature: txHash,
      expectedRecipientOwner: expectedOwner,
      expectedRecipientAta: pool.solanaSplitterPda ? derivedSol.reserveUsdcAta : null,
      usdcMint: SOLANA_USDC_MINT,
    });
  } else {
    const expectedEthRecipient = pool.ethSplitterAddress
      ? pool.ethVaultAddress || getEthPrizeTreasuryAddress()
      : getEthPrizeTreasuryAddress();
    if (!expectedEthRecipient) {
      return NextResponse.json(
        {
          error:
            "Ethereum USDC treasury address is not configured yet (NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS).",
        },
        { status: 503 }
      );
    }
    verified = await verifyEthUsdcDeposit({
      txHash,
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
  if (user) {
    const ownsDonorWallet = await verifyUserOwnsDepositWallet(
      user,
      rawChain,
      verified.donorAddress
    );
    if (!ownsDonorWallet) {
      return NextResponse.json(
        {
          error:
            "This transaction was sent from a wallet that is not linked to your account.",
        },
        { status: 403 }
      );
    }
  }

  try {
    const { donation, pool: updatedPool } = await recordVerifiedDonation({
      topicType: rawType,
      topicKey,
      label: body.label,
      chain: rawChain,
      txHash,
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
      err instanceof DuplicateDepositTxError ||
      (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")
    ) {
      return NextResponse.json(
        { error: "This transaction has already been credited." },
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
