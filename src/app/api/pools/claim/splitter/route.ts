import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { Connection } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import { isValidSolanaSignature } from "@/lib/protocol/tips";
import {
  getSolanaSplitterProgramId,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";
import { buildSolanaSplitterWithdrawTx } from "@/lib/prize-pools/multisplitter-sync";
import { DuplicateDepositTxError, lockDepositTxHash } from "@/lib/prize-pools/service";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";

export const dynamic = "force-dynamic";

const MAX_SPLITTER_PDAS = 25;

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * GET /api/pools/claim/splitter?wallet=<solanaAddress>
 * Builds an unsigned trustless `withdraw_usdc(0)` Solana transaction pulling accrued USDC
 * directly from all on-chain domain/board `splitter_vault` PDAs for the signed-in commenter.
 */
export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const programId = getSolanaSplitterProgramId();
  if (!programId) {
    return withV1Cors(
      NextResponse.json({
        enabled: false,
        serializedTxBase64: null,
        claimablePools: [],
      }),
      origin
    );
  }

  const wallet = (
    req.nextUrl.searchParams.get("wallet")?.trim() ||
    user.walletAddress ||
    ""
  ).trim();
  if (!isValidSolanaAddress(wallet)) {
    return withV1Cors(
      NextResponse.json(
        { error: "Connect a Solana wallet to claim from on-chain splitter vaults." },
        { status: 400 }
      ),
      origin
    );
  }

  const accruedRows = await prisma.prizePoolEarning.findMany({
    where: {
      userId: user.id,
      status: "accrued",
      pool: { solanaSplitterPda: { not: null } },
      distribution: { solanaTxSig: { not: null } },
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
    return withV1Cors(
      NextResponse.json({
        enabled: true,
        serializedTxBase64: null,
        claimablePools: [],
      }),
      origin
    );
  }

  const built = await buildSolanaSplitterWithdrawTx({
    userWalletAddress: wallet,
    pools: Array.from(uniquePools.values()),
  });

  return withV1Cors(
    NextResponse.json({
      enabled: true,
      programId,
      serializedTxBase64: built?.serializedTxBase64 ?? null,
      claimablePools: built?.claimablePools ?? [],
    }),
    origin
  );
}

/**
 * POST /api/pools/claim/splitter
 * Confirms a user-signed on-chain `withdraw_usdc` signature and marks the matching
 * on-chain splitter `PrizePoolEarning` rows as `claimed` + logs a `UserWalletLedger` entry.
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = v1CorsHeaders(origin);
  const respond = (payload: unknown, status = 200) =>
    withV1Cors(NextResponse.json(payload, { status }), origin);

  const rl = await checkRateLimit(`pool-claim-splitter:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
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

  const conn = new Connection(getSolanaRpcUrl(), "confirmed");
  const tx = await conn.getTransaction(txSig, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  if (!tx || tx.meta?.err != null) {
    return respond(
      { error: "Solana withdraw transaction not confirmed or failed on-chain." },
      400
    );
  }

  // Strictly verify the transaction was signed by `wallet`, invoked the configured
  // Multi-Splitter program, and passed `wallet` + at least one of the requested PDAs.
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

  const invokedPdas = new Set<string>();
  let invokedSplitterProgram = false;
  for (const ix of tx.transaction.message.compiledInstructions) {
    const ixProgram = accountKeys.get(ix.programIdIndex)?.toBase58();
    if (ixProgram !== programId) continue;
    invokedSplitterProgram = true;
    const ixAccounts = new Set<string>();
    for (const keyIdx of ix.accountKeyIndexes) {
      const pk = accountKeys.get(keyIdx)?.toBase58();
      if (pk) ixAccounts.add(pk);
    }
    if (!ixAccounts.has(wallet)) continue;
    for (const pda of uniquePdas) {
      if (ixAccounts.has(pda)) {
        invokedPdas.add(pda);
      }
    }
  }

  const verifiedPdas = uniquePdas.filter((p) => invokedPdas.has(p));
  if (!invokedSplitterProgram || verifiedPdas.length === 0) {
    return respond(
      {
        error:
          "Solana transaction did not invoke the Multi-Splitter program for your wallet and requested vault(s).",
      },
      400
    );
  }

  try {
    const { claimedCount, total } = await prisma.$transaction(async (txClient) => {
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

      // Only mark earnings as claimed when their distribution was actually settled on-chain
      // (`distribution.solanaTxSig != null`), so off-chain accrued rewards are never forfeited.
      const rows = await txClient.prizePoolEarning.findMany({
        where: {
          userId: user.id,
          status: "accrued",
          pool: { solanaSplitterPda: { in: verifiedPdas } },
          distribution: { solanaTxSig: { not: null } },
        },
        select: { id: true, amountMicroUsdc: true },
      });

      const sum = rows.reduce((acc, r) => acc + r.amountMicroUsdc, BigInt(0));
      if (rows.length > 0) {
        await txClient.prizePoolEarning.updateMany({
          where: { id: { in: rows.map((r) => r.id) }, status: "accrued" },
          data: {
            status: "claimed",
            payoutChain: "solana",
            payoutAddress: wallet,
            claimTxHash: txSig,
            claimedAt: new Date(),
          },
        });
        await txClient.userWalletLedger.create({
          data: {
            userId: user.id,
            wallet: "comment_earnings",
            kind: "prize_pool_claim",
            amountMicroUsdc: sum,
            chain: "solana",
            txHash: txSig,
            note: `Withdrew from on-chain Solana Multi-Splitter vaults (${verifiedPdas.length} ${
              verifiedPdas.length === 1 ? "pool" : "pools"
            })`,
          },
        });
      }

      return { claimedCount: rows.length, total: sum };
    });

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
    console.error("[api/pools/claim/splitter] error:", err);
    return respond({ error: "Failed to confirm Solana splitter withdrawal." }, 500);
  }
}
