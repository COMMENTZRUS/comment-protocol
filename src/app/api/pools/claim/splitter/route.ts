import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { createSolanaConnection, redactRpcError } from "@/lib/protocol/rpc";
import { isValidSolanaSignature } from "@/lib/protocol/tips";
import {
  getSolanaSplitterProgramId,
  isValidSolanaAddress,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";
import { buildSolanaSplitterWithdrawTx } from "@/lib/prize-pools/multisplitter-sync";
import {
  DuplicateDepositTxError,
  lockDepositTxHash,
  SPLITTER_SETTLED_EARNING_WHERE,
} from "@/lib/prize-pools/service";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";

export const dynamic = "force-dynamic";

const MAX_SPLITTER_PDAS = 25;
const MAX_CLAIM_AGE_SECONDS = 24 * 60 * 60;
const MAX_FUTURE_SKEW_SECONDS = 300;
const WITHDRAW_USDC_DISCRIMINATOR = crypto
  .createHash("sha256")
  .update("global:withdraw_usdc")
  .digest()
  .subarray(0, 8);

type TokenBalanceLike = {
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
};

function solanaUsdcNetDeltaForOwner(
  meta: {
    preTokenBalances?: TokenBalanceLike[] | null;
    postTokenBalances?: TokenBalanceLike[] | null;
  } | null | undefined,
  owner: string,
  usdcMint = SOLANA_USDC_MINT
): bigint {
  let pre = BigInt(0);
  let post = BigInt(0);
  for (const b of meta?.preTokenBalances ?? []) {
    if (b.mint === usdcMint && b.owner === owner && b.uiTokenAmount?.amount) {
      pre += BigInt(b.uiTokenAmount.amount);
    }
  }
  for (const b of meta?.postTokenBalances ?? []) {
    if (b.mint === usdcMint && b.owner === owner && b.uiTokenAmount?.amount) {
      post += BigInt(b.uiTokenAmount.amount);
    }
  }
  return post - pre;
}

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

/**
 * GET /api/pools/claim/splitter?wallet=<solanaAddress>
 * Builds an unsigned trustless `withdraw_usdc(0)` Solana transaction pulling accrued USDC
 * directly from all on-chain domain/board `splitter_vault` PDAs for the signed-in commenter.
 */
export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const respond = (payload: unknown, status = 200) => {
    const res = NextResponse.json(payload, { status });
    res.headers.set("Cache-Control", "private, no-store");
    return withFirstPartyCors(res, origin);
  };

  const rl = await checkRateLimit(`pool-claim-splitter-get:${getClientIp(req)}`, 20, 60);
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

  const programId = getSolanaSplitterProgramId();
  if (!programId) {
    return respond({
      enabled: false,
      serializedTxBase64: null,
      claimablePools: [],
    });
  }

  const wallet = (
    req.nextUrl.searchParams.get("wallet")?.trim() ||
    user.walletAddress ||
    ""
  ).trim();
  if (!isValidSolanaAddress(wallet)) {
    return respond(
      { error: "Connect a Solana wallet to claim from on-chain splitter vaults." },
      400
    );
  }

  // Verify caller actually owns `?wallet=` before building a claim tx
  const ownsWallet =
    user.walletAddress === wallet ||
    (await verifyPrivyUserOwnsSolanaWallet(user.privyDid, wallet, true));
  if (!ownsWallet) {
    return respond({ error: "Wallet address is not linked to your account." }, 403);
  }

  const accruedRows = await prisma.prizePoolEarning.findMany({
    where: {
      userId: user.id,
      status: "accrued",
      ...SPLITTER_SETTLED_EARNING_WHERE,
    },
    include: {
      pool: { select: { topicType: true, topicKey: true, solanaSplitterPda: true } },
    },
  });

  const uniquePools = new Map<string, { topicType: string; topicKey: string }>();
  for (const row of accruedRows) {
    uniquePools.set(`${row.pool.topicType}:${row.pool.topicKey}`, {
      topicType: row.pool.topicType,
      topicKey: row.pool.topicKey,
    });
  }

  if (uniquePools.size === 0) {
    return respond({
      enabled: true,
      serializedTxBase64: null,
      claimablePools: [],
    });
  }

  try {
    const built = await buildSolanaSplitterWithdrawTx({
      userWalletAddress: wallet,
      pools: Array.from(uniquePools.values()),
    });

    return respond({
      enabled: true,
      programId,
      serializedTxBase64: built?.serializedTxBase64 ?? null,
      claimablePools: built?.claimablePools ?? [],
    });
  } catch (err) {
    console.error("[api/pools/claim/splitter] GET build error:", redactRpcError(err));
    return respond({ error: "Failed to prepare splitter withdrawal transaction." }, 503);
  }
}

/**
 * POST /api/pools/claim/splitter
 * Confirms a user-signed on-chain `withdraw_usdc` signature and marks the matching
 * on-chain splitter `PrizePoolEarning` rows as `claimed` + logs a `UserWalletLedger` entry.
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const respond = (payload: unknown, status = 200) => {
    const res = NextResponse.json(payload, { status });
    res.headers.set("Cache-Control", "private, no-store");
    return withFirstPartyCors(res, origin);
  };

  const rl = await checkRateLimit(`pool-claim-splitter:${getClientIp(req)}`, 20, 60, {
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

  const programId = getSolanaSplitterProgramId();
  if (!programId) {
    return respond({ error: "Solana Multi-Splitter program is not configured." }, 503);
  }

  const body = (await req.json().catch(() => null)) as {
    txSignature?: unknown;
    walletAddress?: unknown;
    splitterPdas?: unknown;
  } | null;

  const txSig = typeof body?.txSignature === "string" ? body.txSignature.trim() : "";
  const wallet = (
    typeof body?.walletAddress === "string" && body.walletAddress.trim()
      ? body.walletAddress.trim()
      : user.walletAddress || ""
  ).trim();
  const rawPdas = Array.isArray(body?.splitterPdas) ? body.splitterPdas : [];

  if (
    !txSig ||
    !isValidSolanaSignature(txSig) ||
    !isValidSolanaAddress(wallet) ||
    rawPdas.length === 0 ||
    rawPdas.length > MAX_SPLITTER_PDAS
  ) {
    return respond(
      {
        error: `Expected { txSignature, walletAddress, splitterPdas[1..${MAX_SPLITTER_PDAS}] }.`,
      },
      400
    );
  }

  const uniquePdas: string[] = [];
  const seenPdas = new Set<string>();
  for (const item of rawPdas) {
    if (typeof item !== "string") {
      return respond({ error: "Invalid splitter PDA in list." }, 400);
    }
    const clean = item.trim();
    if (!isValidSolanaAddress(clean)) {
      return respond({ error: "Invalid splitter PDA in list." }, 400);
    }
    if (!seenPdas.has(clean)) {
      seenPdas.add(clean);
      uniquePdas.push(clean);
    }
  }

  const ownsWallet =
    user.walletAddress === wallet ||
    (await verifyPrivyUserOwnsSolanaWallet(user.privyDid, wallet));
  if (!ownsWallet) {
    return respond({ error: "Wallet address is not linked to your account." }, 403);
  }

  // Reject already-recorded signatures before hitting RPC
  const [existingLedger, existingEarning] = await Promise.all([
    prisma.userWalletLedger.findUnique({ where: { txHash: txSig }, select: { id: true } }),
    prisma.prizePoolEarning.findFirst({ where: { claimTxHash: txSig }, select: { id: true } }),
  ]);
  if (existingLedger || existingEarning) {
    return respond(
      { error: "This withdraw transaction signature has already been recorded." },
      409
    );
  }

  const conn = createSolanaConnection("finalized", 15_000);
  let tx;
  try {
    tx = await conn.getTransaction(txSig, {
      commitment: "finalized",
      maxSupportedTransactionVersion: 0,
    });
  } catch (rpcErr) {
    console.error("[api/pools/claim/splitter] Solana RPC lookup failed:", redactRpcError(rpcErr));
    return respond(
      { error: `Solana RPC lookup failed: ${redactRpcError(rpcErr)}` },
      503
    );
  }
  if (!tx || tx.meta?.err != null) {
    return respond(
      { error: "Solana withdraw transaction is not finalized or failed on-chain." },
      400
    );
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    typeof tx.blockTime !== "number" ||
    !Number.isFinite(tx.blockTime) ||
    nowSec - tx.blockTime > MAX_CLAIM_AGE_SECONDS ||
    tx.blockTime > nowSec + MAX_FUTURE_SKEW_SECONDS
  ) {
    return respond(
      { error: "Solana withdraw transaction must be finalized within the last 24 hours." },
      400
    );
  }

  // M-15: Strictly verify the transaction was signed by `wallet`, invoked `withdraw_usdc`
  // (exact 8-byte Anchor discriminator) with positional accounts `[0]=wallet, [1]=poolPda`,
  // and produced positive USDC outflow from each touched PDA's `splitterVault` matching wallet inflow.
  const accountKeys = tx.transaction.message.getAccountKeys({
    accountKeysFromLookups: tx.meta?.loadedAddresses,
  });
  const numSigners = tx.transaction.message.header.numRequiredSignatures;
  const signerKeys = new Set<string>();
  for (let i = 0; i < numSigners; i++) {
    const pk = accountKeys.get(i);
    if (pk) signerKeys.add(pk.toBase58());
  }
  if (!signerKeys.has(wallet)) {
    return respond(
      { error: "Solana withdraw transaction was not signed by the specified wallet." },
      400
    );
  }

  const touchedPdas = new Set<string>();
  let invokedWithdrawUsdc = false;
  for (const ix of tx.transaction.message.compiledInstructions) {
    const ixProgram = accountKeys.get(ix.programIdIndex)?.toBase58();
    if (ixProgram !== programId) continue;
    const rawData = Buffer.from(ix.data);
    if (
      rawData.length < 8 ||
      !rawData.subarray(0, 8).equals(WITHDRAW_USDC_DISCRIMINATOR)
    ) {
      continue;
    }
    // WithdrawUsdc account order: [0]=user, [1]=pool, [2]=user_share, [3]=splitter_vault, [4]=user_usdc_ata, [5]=token_program
    if (ix.accountKeyIndexes.length < 6) continue;
    const userAcct = accountKeys.get(ix.accountKeyIndexes[0])?.toBase58();
    if (userAcct !== wallet) continue;
    invokedWithdrawUsdc = true;
    const poolPda = accountKeys.get(ix.accountKeyIndexes[1])?.toBase58();
    if (poolPda && seenPdas.has(poolPda)) {
      touchedPdas.add(poolPda);
    }
  }

  if (!invokedWithdrawUsdc || touchedPdas.size === 0) {
    return respond(
      {
        error:
          "Solana transaction did not invoke withdraw_usdc on the Multi-Splitter program for your wallet and requested vault(s).",
      },
      400
    );
  }

  const netWalletDelta = solanaUsdcNetDeltaForOwner(tx.meta, wallet);
  if (netWalletDelta <= BigInt(0)) {
    return respond(
      { error: "Solana splitter claim transaction did not credit USDC to the specified wallet." },
      400
    );
  }

  const claimedByPda = new Map<string, bigint>();
  const verifiedPdas: string[] = [];
  let totalVaultOutflow = BigInt(0);
  for (const pda of uniquePdas) {
    if (!touchedPdas.has(pda)) continue;
    const vaultDelta = solanaUsdcNetDeltaForOwner(tx.meta, pda);
    if (vaultDelta < BigInt(0)) {
      const outflow = -vaultDelta;
      claimedByPda.set(pda, outflow);
      verifiedPdas.push(pda);
      totalVaultOutflow += outflow;
    }
  }

  if (totalVaultOutflow <= BigInt(0) || verifiedPdas.length === 0) {
    return respond(
      {
        error:
          "Solana splitter claim transaction had no verified USDC outflow from the claimed splitter vault(s).",
      },
      400
    );
  }

  const verifiedClaimedMicroUsdc =
    netWalletDelta < totalVaultOutflow ? netWalletDelta : totalVaultOutflow;

  try {
    const { claimedCount, total } = await prisma.$transaction(
      async (txClient) => {
        // M-V4-20: Acquire per-user advisory lock alongside txSig lock to prevent partial-claim races
        const userLockKey = `splitter-claim:${user.id}`;
        await txClient.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userLockKey}))`;
        await lockDepositTxHash(txClient, txSig);

        const [dupLedger, dupEarning] = await Promise.all([
          txClient.userWalletLedger.findUnique({
            where: { txHash: txSig },
            select: { id: true },
          }),
          txClient.prizePoolEarning.findFirst({
            where: { claimTxHash: txSig },
            select: { id: true },
          }),
        ]);
        if (dupLedger || dupEarning) {
          throw new DuplicateDepositTxError(
            "This withdraw transaction signature has already been recorded."
          );
        }

        // M-15: Reconcile per-PDA verified USDC outflow against accrued splitter earnings
        // oldest-first with partial `collectedMicroUsdc` tracking so partial `withdraw_usdc`
        // never marks unclaimed balances as fully claimed or logs inflated ledger amounts.
        const rows = await txClient.prizePoolEarning.findMany({
          where: {
            userId: user.id,
            status: "accrued",
            pool: { solanaSplitterPda: { in: verifiedPdas } },
            ...SPLITTER_SETTLED_EARNING_WHERE,
          },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            amountMicroUsdc: true,
            collectedMicroUsdc: true,
            pool: { select: { solanaSplitterPda: true } },
          },
        });

        // M-V4-20: Skip UserWalletLedger write when no accrued splitter earnings match
        if (rows.length === 0) {
          return { claimedCount: 0, total: BigInt(0) };
        }

        const rowsByPda = new Map<string, typeof rows>();
        for (const r of rows) {
          const pda = r.pool.solanaSplitterPda;
          if (!pda) continue;
          const list = rowsByPda.get(pda) ?? [];
          list.push(r);
          rowsByPda.set(pda, list);
        }

        let globalRemaining = verifiedClaimedMicroUsdc;
        const fullClaimIds: string[] = [];
        const partialUpdates: Array<{ id: string; nextCollected: bigint }> = [];

        for (const pda of verifiedPdas) {
          if (globalRemaining <= BigInt(0)) break;
          let pdaRemaining = claimedByPda.get(pda) ?? BigInt(0);
          if (pdaRemaining > globalRemaining) {
            pdaRemaining = globalRemaining;
          }
          for (const r of rowsByPda.get(pda) ?? []) {
            if (pdaRemaining <= BigInt(0)) break;
            const alreadyCollected = r.collectedMicroUsdc ?? BigInt(0);
            const uncollected = r.amountMicroUsdc - alreadyCollected;
            if (uncollected <= BigInt(0)) continue;

            if (pdaRemaining >= uncollected) {
              fullClaimIds.push(r.id);
              pdaRemaining -= uncollected;
              globalRemaining -= uncollected;
            } else {
              partialUpdates.push({
                id: r.id,
                nextCollected: alreadyCollected + pdaRemaining,
              });
              globalRemaining -= pdaRemaining;
              pdaRemaining = BigInt(0);
            }
          }
        }

        // H-V4-31: Batch full claims with `updateMany` guarded by `status: "accrued"`
        if (fullClaimIds.length > 0) {
          await txClient.prizePoolEarning.updateMany({
            where: { id: { in: fullClaimIds }, status: "accrued" },
            data: {
              status: "claimed",
              payoutChain: "solana",
              payoutAddress: wallet,
              claimTxHash: txSig,
              claimedAt: new Date(),
            },
          });
        }

        for (const partial of partialUpdates) {
          await txClient.prizePoolEarning.updateMany({
            where: { id: partial.id, status: "accrued" },
            data: {
              collectedMicroUsdc: partial.nextCollected,
              payoutChain: "solana",
              payoutAddress: wallet,
            },
          });
        }

        const reconciledTotal = verifiedClaimedMicroUsdc - globalRemaining;
        if (reconciledTotal > BigInt(0)) {
          await txClient.userWalletLedger.create({
            data: {
              userId: user.id,
              wallet: "comment_earnings",
              kind: "prize_pool_claim",
              amountMicroUsdc: verifiedClaimedMicroUsdc,
              chain: "solana",
              txHash: txSig,
              note: `Withdrew from on-chain Solana Multi-Splitter vaults (${verifiedPdas.length} ${
                verifiedPdas.length === 1 ? "pool" : "pools"
              })`,
            },
          });
        }

        return { claimedCount: fullClaimIds.length, total: verifiedClaimedMicroUsdc };
      },
      { timeout: 20_000 }
    );

    return respond({
      ok: true,
      txSignature: txSig,
      claimedCount,
      claimedMicroUsdc: total.toString(),
    });
  } catch (err) {
    if (
      err instanceof DuplicateDepositTxError ||
      (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")
    ) {
      return respond(
        { error: "This withdraw transaction signature has already been recorded." },
        409
      );
    }
    console.error("[api/pools/claim/splitter] error:", redactRpcError(err));
    return respond({ error: "Failed to confirm Solana splitter withdrawal." }, 500);
  }
}
