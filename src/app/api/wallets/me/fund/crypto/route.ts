import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthPrizeTreasuryAddress,
  getSolanaPrizeTreasuryAddress,
  isValidPayoutChain,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";
import {
  verifyEthUsdcDeposit,
  verifySolanaUsdcDeposit,
} from "@/lib/prize-pools/verify-usdc";
import {
  DuplicateDepositTxError,
  isDepositTxAlreadyUsed,
  lockDepositTxHash,
  verifyUserOwnsDepositWallet,
} from "@/lib/prize-pools/service";

const FUNDABLE_WALLETS = new Set(["reputation", "tip_jar"]);
const EVM_TX_RE = /^0x[0-9a-f]{64}$/;

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`wallet-fund-crypto:${getClientIp(req)}`, 15, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    wallet?: unknown;
    chain?: unknown;
    txHash?: unknown;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const wallet = typeof body.wallet === "string" ? body.wallet.trim().toLowerCase() : "";
  const chain = typeof body.chain === "string" ? body.chain.trim().toLowerCase() : "";
  const rawTxHash = typeof body.txHash === "string" ? body.txHash.trim() : "";

  if (!FUNDABLE_WALLETS.has(wallet)) {
    return NextResponse.json(
      { error: "wallet must be 'reputation' or 'tip_jar'." },
      { status: 400 }
    );
  }
  if (!isValidPayoutChain(chain)) {
    return NextResponse.json(
      { error: "chain must be 'solana' or 'ethereum'." },
      { status: 400 }
    );
  }

  const txHash = chain === "ethereum" ? rawTxHash.toLowerCase() : rawTxHash;
  if (!txHash || txHash.length > 140) {
    return NextResponse.json({ error: "Missing or invalid transaction hash." }, { status: 400 });
  }
  if (chain === "ethereum" && !EVM_TX_RE.test(txHash)) {
    return NextResponse.json(
      { error: "Ethereum transaction hash must be a 66-character 0x hex hash." },
      { status: 400 }
    );
  }

  // Prevent replay across all 4 deposit/mint tables before RPC verification
  if (await isDepositTxAlreadyUsed(prisma, txHash)) {
    return NextResponse.json(
      { error: "This transaction has already been credited." },
      { status: 409 }
    );
  }

  let verified;
  if (chain === "solana") {
    const solTreasury = getSolanaPrizeTreasuryAddress();
    if (!solTreasury) {
      return NextResponse.json(
        { error: "Solana USDC treasury is not configured yet." },
        { status: 503 }
      );
    }
    verified = await verifySolanaUsdcDeposit({
      txSignature: txHash,
      expectedRecipientOwner: solTreasury,
      usdcMint: SOLANA_USDC_MINT,
    });
  } else {
    const ethTreasury = getEthPrizeTreasuryAddress();
    if (!ethTreasury) {
      return NextResponse.json(
        { error: "Ethereum USDC treasury is not configured yet." },
        { status: 503 }
      );
    }
    verified = await verifyEthUsdcDeposit({
      txHash,
      expectedRecipientAddress: ethTreasury,
      usdcContract: ETH_USDC_ADDRESS,
      chainId: ETH_PRIZE_CHAIN_ID,
    });
  }

  if (!verified.ok) {
    return NextResponse.json({ error: verified.error }, { status: 400 });
  }

  const ownsDonorWallet = await verifyUserOwnsDepositWallet(
    user,
    chain,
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

  const amountMicro = verified.amountMicroUsdc;
  if (amountMicro < BigInt(10000)) {
    return NextResponse.json(
      { error: "Minimum deposit is $0.01 USDC." },
      { status: 400 }
    );
  }

  try {
    const updatedUser = await prisma.$transaction(async (tx) => {
      await lockDepositTxHash(tx, txHash);
      if (await isDepositTxAlreadyUsed(tx, txHash)) {
        throw new DuplicateDepositTxError();
      }

      await tx.userWalletLedger.create({
        data: {
          userId: user.id,
          wallet,
          kind: chain === "solana" ? "fund_usdc_sol" : "fund_usdc_eth",
          amountMicroUsdc: amountMicro,
          chain,
          txHash,
          note:
            wallet === "reputation"
              ? `Funded Reputation Wallet (${chain === "solana" ? "USDC-SOL" : "USDC-ETH"})`
              : `Funded Tip Jar (${chain === "solana" ? "USDC-SOL" : "USDC-ETH"})`,
        },
      });

      return tx.user.update({
        where: { id: user.id },
        data:
          wallet === "reputation"
            ? { reputationMicroUsdc: { increment: amountMicro } }
            : { tipJarMicroUsdc: { increment: amountMicro } },
        select: {
          reputationMicroUsdc: true,
          tipJarMicroUsdc: true,
        },
      });
    });

    return NextResponse.json({
      ok: true,
      wallet,
      chain,
      txHash,
      creditedMicroUsdc: amountMicro.toString(),
      reputationMicroUsdc: updatedUser.reputationMicroUsdc.toString(),
      tipJarMicroUsdc: updatedUser.tipJarMicroUsdc.toString(),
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
    console.error("[api/wallets/me/fund/crypto] error:", err);
    return NextResponse.json(
      { error: "Could not record verified USDC deposit." },
      { status: 500 }
    );
  }
}
