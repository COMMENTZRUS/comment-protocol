import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import { redactRpcError } from "@/lib/protocol/rpc";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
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

export const dynamic = "force-dynamic";

const FUNDABLE_WALLETS = new Set(["reputation", "tip_jar"]);
const EVM_TX_RE = /^0x[0-9a-f]{64}$/;

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const respond = (payload: unknown, status = 200) => {
    const res = NextResponse.json(payload, { status });
    res.headers.set("Cache-Control", "private, no-store");
    return withFirstPartyCors(res, origin);
  };

  const rl = await checkRateLimit(`wallet-fund-crypto:${getClientIp(req)}`, 15, 60, {
    failClosed: true,
  });
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const authHeader = req.headers.get("authorization");
  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse(corsHeaders);
  }

  const user = await getAuthedPrivyUser(authHeader);
  if (!user) {
    return respond({ error: "Unauthorized" }, 401);
  }

  let body: {
    wallet?: unknown;
    chain?: unknown;
    txHash?: unknown;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return respond({ error: "Invalid JSON body." }, 400);
  }

  const wallet = typeof body.wallet === "string" ? body.wallet.trim().toLowerCase() : "";
  const chain = typeof body.chain === "string" ? body.chain.trim().toLowerCase() : "";
  const rawTxHash = typeof body.txHash === "string" ? body.txHash.trim() : "";

  if (!FUNDABLE_WALLETS.has(wallet)) {
    return respond({ error: "wallet must be 'reputation' or 'tip_jar'." }, 400);
  }
  if (!isValidPayoutChain(chain)) {
    return respond({ error: "chain must be 'solana' or 'ethereum'." }, 400);
  }

  const txHash = chain === "ethereum" ? rawTxHash.toLowerCase() : rawTxHash;
  if (!txHash || txHash.length > 140) {
    return respond({ error: "Missing or invalid transaction hash." }, 400);
  }
  if (chain === "ethereum" && !EVM_TX_RE.test(txHash)) {
    return respond(
      { error: "Ethereum transaction hash must be a 66-character 0x hex hash." },
      400
    );
  }

  // Prevent replay across all 4 deposit/mint tables before RPC verification
  if (await isDepositTxAlreadyUsed(prisma, txHash)) {
    return respond({ error: "This transaction has already been credited." }, 409);
  }

  let verified;
  if (chain === "solana") {
    const solTreasury = getSolanaPrizeTreasuryAddress();
    const solRevenue = getSolanaFeeAddress();
    if (!solTreasury) {
      return respond({ error: "Solana USDC treasury is not configured yet." }, 503);
    }
    // Reputation deposits route to the dedicated Revenue Server Wallet (fallback to Reserve wallet)
    if (wallet === "reputation" && solRevenue && solRevenue !== solTreasury) {
      const revCheck = await verifySolanaUsdcDeposit({
        txSignature: txHash,
        expectedRecipientOwner: solRevenue,
        usdcMint: SOLANA_USDC_MINT,
      });
      verified = revCheck.ok
        ? revCheck
        : await verifySolanaUsdcDeposit({
            txSignature: txHash,
            expectedRecipientOwner: solTreasury,
            usdcMint: SOLANA_USDC_MINT,
          });
    } else {
      verified = await verifySolanaUsdcDeposit({
        txSignature: txHash,
        expectedRecipientOwner: solTreasury,
        usdcMint: SOLANA_USDC_MINT,
      });
    }
  } else {
    const ethTreasury = getEthPrizeTreasuryAddress();
    const ethRevenue = getEthFeeAddress();
    if (!ethTreasury) {
      return respond({ error: "Ethereum USDC treasury is not configured yet." }, 503);
    }
    if (
      wallet === "reputation" &&
      ethRevenue &&
      ethRevenue.toLowerCase() !== ethTreasury.toLowerCase()
    ) {
      const revCheck = await verifyEthUsdcDeposit({
        txHash,
        expectedRecipientAddress: ethRevenue,
        usdcContract: ETH_USDC_ADDRESS,
        chainId: ETH_PRIZE_CHAIN_ID,
      });
      verified = revCheck.ok
        ? revCheck
        : await verifyEthUsdcDeposit({
            txHash,
            expectedRecipientAddress: ethTreasury,
            usdcContract: ETH_USDC_ADDRESS,
            chainId: ETH_PRIZE_CHAIN_ID,
          });
    } else {
      verified = await verifyEthUsdcDeposit({
        txHash,
        expectedRecipientAddress: ethTreasury,
        usdcContract: ETH_USDC_ADDRESS,
        chainId: ETH_PRIZE_CHAIN_ID,
      });
    }
  }

  if (!verified.ok) {
    return respond({ error: redactRpcError(verified.error) }, 400);
  }

  const ownsDonorWallet = await verifyUserOwnsDepositWallet(
    user,
    chain,
    verified.donorAddress
  );
  if (!ownsDonorWallet) {
    return respond(
      { error: "This transaction was sent from a wallet that is not linked to your account." },
      403
    );
  }

  const amountMicro = verified.amountMicroUsdc;
  if (amountMicro < BigInt(10000)) {
    return respond({ error: "Minimum deposit is $0.01 USDC." }, 400);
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

    return respond({
      ok: true,
      wallet,
      chain,
      txHash,
      creditedMicroUsdc: amountMicro.toString(),
      creditedUsdc: Number(amountMicro) / 1_000_000,
      reputationMicroUsdc: updatedUser.reputationMicroUsdc.toString(),
      tipJarMicroUsdc: updatedUser.tipJarMicroUsdc.toString(),
    });
  } catch (err) {
    if (
      err instanceof DuplicateDepositTxError ||
      (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")
    ) {
      return respond({ error: "This transaction has already been credited." }, 409);
    }
    console.error("[api/wallets/me/fund/crypto] error:", err);
    return respond({ error: "Could not record verified USDC deposit." }, 500);
  }
}
