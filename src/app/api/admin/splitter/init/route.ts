import { NextResponse } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import {
  cronAuthFailureResponse,
  cronNotConfiguredResponse,
  getCronSecrets,
  verifyCronBearer,
} from "@/lib/cron-auth";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import {
  getPrivySolanaServerWallet,
  signAndSendSolanaTxViaPrivy,
} from "@/lib/privy-server-wallets";
import { getSolanaSplitterProgramId } from "@/lib/prize-pools/config";
import {
  depositUsdcToSolanaMultiSplitterPool,
  ensureProtocolConfigInitialized,
} from "@/lib/prize-pools/multisplitter-sync";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/splitter/init (CRON_SECRET gated)
 * 1. Initializes the one-time global `ProtocolConfig` PDA on `usdc-prize-splitter` with our
 *    Privy Solana Server Wallet as admin + canonical Solana USDC mint.
 * 2. Optionally migrates existing funded pools (with `solanaSplitterPda == null` and
 *    `solanaBalanceMicroUsdc > 0`) into their own unique trustless on-chain `reserve_vault` PDAs
 *    when `{ migrateExisting: true }` is passed in the JSON body.
 */
export async function POST(req: Request) {
  const secrets = getCronSecrets();
  if (secrets.length === 0) return cronNotConfiguredResponse();
  if (!verifyCronBearer(req.headers.get("authorization"))) {
    return cronAuthFailureResponse();
  }

  const programIdStr = getSolanaSplitterProgramId();
  if (!programIdStr) {
    return NextResponse.json(
      { error: "NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID is not configured." },
      { status: 503 }
    );
  }
  const privySol = getPrivySolanaServerWallet();
  if (!privySol) {
    return NextResponse.json(
      { error: "PRIVY_SOLANA_PRIZE_WALLET_ID is not configured." },
      { status: 503 }
    );
  }

  const body = (await req.json().catch(() => ({}))) as { migrateExisting?: boolean };
  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const programId = new PublicKey(programIdStr);

  const { configPda, initTxSig } = await ensureProtocolConfigInitialized(
    connection,
    programId,
    {
      publicKey: new PublicKey(privySol.address),
      send: (conn, tx) => signAndSendSolanaTxViaPrivy(tx, conn),
    }
  );

  const migrated: Array<{
    topicType: string;
    topicKey: string;
    amountMicroUsdc: string;
    splitterPda: string;
    reserveVaultAta: string;
    txSig: string;
  }> = [];

  if (body.migrateExisting) {
    const legacyPools = await prisma.prizePool.findMany({
      where: {
        solanaSplitterPda: null,
        solanaBalanceMicroUsdc: { gt: BigInt(0) },
      },
      take: 50,
    });

    for (const pool of legacyPools) {
      const res = await depositUsdcToSolanaMultiSplitterPool({
        topicType: pool.topicType,
        topicKey: pool.topicKey,
        dailyBps: pool.dailyDistributionBps,
        amountMicroUsdc: pool.solanaBalanceMicroUsdc,
        operator: null,
      });
      if (res) {
        await prisma.prizePool.update({
          where: { id: pool.id },
          data: {
            solanaSplitterPda: res.splitterPda,
            solanaReserveAddress: res.reserveAuthorityPda,
          },
        });
        migrated.push({
          topicType: pool.topicType,
          topicKey: pool.topicKey,
          amountMicroUsdc: pool.solanaBalanceMicroUsdc.toString(),
          splitterPda: res.splitterPda,
          reserveVaultAta: res.reserveVaultAta,
          txSig: res.txSig,
        });
      }
    }
  }

  return NextResponse.json({
    ok: true,
    programId: programIdStr,
    adminWallet: privySol.address,
    protocolConfigPda: configPda.toBase58(),
    configInitTxSig: initTxSig,
    migratedCount: migrated.length,
    migrated,
  });
}
