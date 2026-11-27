import { NextRequest, NextResponse } from "next/server";
import { Connection } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import {
  getSolanaSplitterProgramId,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";
import { buildSolanaSplitterWithdrawTx } from "@/lib/prize-pools/multisplitter-sync";

export const dynamic = "force-dynamic";

/**
 * GET /api/pools/claim/splitter?wallet=<solanaAddress>
 * Builds an unsigned trustless `withdraw_usdc(0)` Solana transaction pulling accrued USDC
 * directly from all on-chain domain `splitter_vault` PDAs for the signed-in commenter.
 */
export async function GET(req: NextRequest) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const programId = getSolanaSplitterProgramId();
  if (!programId) {
    return NextResponse.json({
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
    return NextResponse.json(
      { error: "Connect a Solana wallet to claim from on-chain splitter vaults." },
      { status: 400 }
    );
  }

  const accruedRows = await prisma.prizePoolEarning.findMany({
    where: {
      userId: user.id,
      status: "accrued",
      pool: { solanaSplitterPda: { not: null } },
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
    return NextResponse.json({
      enabled: true,
      serializedTxBase64: null,
      claimablePools: [],
    });
  }

  const built = await buildSolanaSplitterWithdrawTx({
    userWalletAddress: wallet,
    pools: Array.from(uniquePools.values()),
  });

  return NextResponse.json({
    enabled: true,
    programId,
    serializedTxBase64: built?.serializedTxBase64 ?? null,
    claimablePools: built?.claimablePools ?? [],
  });
}

/**
 * POST /api/pools/claim/splitter
 * Confirms a user-signed on-chain `withdraw_usdc` signature and marks the matching
 * on-chain splitter `PrizePoolEarning` rows as `claimed` + logs a `UserWalletLedger` entry.
 */
export async function POST(req: NextRequest) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as {
    txSignature?: string;
    walletAddress?: string;
    splitterPdas?: string[];
  } | null;

  const txSig = body?.txSignature?.trim() || "";
  const wallet = (body?.walletAddress?.trim() || user.walletAddress || "").trim();
  const pdas = Array.isArray(body?.splitterPdas) ? body.splitterPdas : [];

  if (!txSig || !isValidSolanaAddress(wallet) || pdas.length === 0) {
    return NextResponse.json(
      { error: "Expected { txSignature, walletAddress, splitterPdas[] }." },
      { status: 400 }
    );
  }

  const conn = new Connection(getSolanaRpcUrl(), "confirmed");
  const tx = await conn.getTransaction(txSig, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  if (!tx || tx.meta?.err != null) {
    return NextResponse.json(
      { error: "Solana withdraw transaction not confirmed or failed on-chain." },
      { status: 400 }
    );
  }

  const rows = await prisma.prizePoolEarning.findMany({
    where: {
      userId: user.id,
      status: "accrued",
      pool: { solanaSplitterPda: { in: pdas } },
    },
    select: { id: true, amountMicroUsdc: true },
  });

  const total = rows.reduce((sum, r) => sum + r.amountMicroUsdc, BigInt(0));
  if (rows.length > 0) {
    await prisma.prizePoolEarning.updateMany({
      where: { id: { in: rows.map((r) => r.id) }, status: "accrued" },
      data: {
        status: "claimed",
        payoutChain: "solana",
        payoutAddress: wallet,
        claimTxHash: txSig,
        claimedAt: new Date(),
      },
    });
    await prisma.userWalletLedger
      .create({
        data: {
          userId: user.id,
          wallet: "comment_earnings",
          kind: "prize_pool_claim",
          amountMicroUsdc: total,
          chain: "solana",
          txHash: txSig,
          note: `Withdrew from on-chain Solana Multi-Splitter vaults (${pdas.length} ${
            pdas.length === 1 ? "domain" : "domains"
          })`,
        },
      })
      .catch(() => {});
  }

  return NextResponse.json({
    ok: true,
    txSignature: txSig,
    claimedCount: rows.length,
    claimedMicroUsdc: total.toString(),
  });
}
