import { NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import {
  adminNotConfiguredResponse,
  cronAuthFailureResponse,
  getAdminSecrets,
  verifyAdminBearer,
} from "@/lib/cron-auth";
import {
  extensionBearerRejectedResponse,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { createSolanaConnection, redactRpcError } from "@/lib/protocol/rpc";
import {
  getPrivySolanaServerWallet,
  signAndSendSolanaTxViaPrivy,
} from "@/lib/privy-server-wallets";
import { getSolanaSplitterProgramId } from "@/lib/prize-pools/config";
import {
  depositUsdcToSolanaMultiSplitterPool,
  ensureProtocolConfigInitialized,
  fetchOnChainPrizePoolState,
  initializeSolanaMultiSplitterPool,
} from "@/lib/prize-pools/multisplitter-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function OPTIONS(req: Request) {
  return firstPartyCorsPreflight(req);
}

/**
 * POST /api/admin/splitter/init (PROTOCOL_ADMIN_SECRET / admin-gated)
 * 1. Initializes the one-time global `ProtocolConfig` PDA on `usdc-prize-splitter` with our
 *    Privy Solana Server Wallet as admin + canonical Solana USDC mint.
 * 2. Optionally migrates existing funded pools (with `solanaSplitterPda == null` and
 *    `solanaBalanceMicroUsdc > 0`) into their own unique trustless on-chain `reserve_vault` PDAs
 *    when `{ migrateExisting: true }` is passed in the JSON body.
 *    Guarded by per-pool Postgres advisory locks + live on-chain reserve vault balance checks
 *    so concurrent or retried admin calls can never double-deposit USDC (L-V4-07).
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const authHeader = req.headers.get("authorization");

  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse(corsHeaders);
  }

  const rl = await checkRateLimit(`admin:splitter:init:${getClientIp(req)}`, 5, 60, {
    failClosed: true,
  });
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const secrets = getAdminSecrets();
  if (secrets.length === 0) {
    return withFirstPartyCors(adminNotConfiguredResponse(), origin);
  }
  if (!verifyAdminBearer(authHeader)) {
    return withFirstPartyCors(cronAuthFailureResponse(), origin);
  }

  const programIdStr = getSolanaSplitterProgramId();
  if (!programIdStr) {
    return withFirstPartyCors(
      NextResponse.json(
        { error: "NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID is not configured." },
        { status: 503, headers: { "Cache-Control": "private, no-store" } }
      ),
      origin
    );
  }
  const privySol = getPrivySolanaServerWallet();
  if (!privySol) {
    return withFirstPartyCors(
      NextResponse.json(
        { error: "PRIVY_SOLANA_PRIZE_WALLET_ID is not configured." },
        { status: 503, headers: { "Cache-Control": "private, no-store" } }
      ),
      origin
    );
  }

  const body = (await req.json().catch(() => ({}))) as { migrateExisting?: boolean };
  const connection = createSolanaConnection("confirmed", 20_000);
  const programId = new PublicKey(programIdStr);

  let configPda: PublicKey;
  let initTxSig: string | null;
  try {
    const initialized = await ensureProtocolConfigInitialized(
      connection,
      programId,
      {
        publicKey: new PublicKey(privySol.address),
        send: (conn, tx, opts) =>
          signAndSendSolanaTxViaPrivy(tx, conn, opts ?? { computeUnitLimit: 100_000 }),
      }
    );
    configPda = initialized.configPda;
    initTxSig = initialized.initTxSig;
  } catch (err) {
    const safeErr = redactRpcError(err);
    console.error("[admin/splitter/init] ensureProtocolConfigInitialized failed:", safeErr);
    return withFirstPartyCors(
      NextResponse.json(
        { error: safeErr },
        { status: 502, headers: { "Cache-Control": "private, no-store" } }
      ),
      origin
    );
  }

  const migrated: Array<{
    topicType: string;
    topicKey: string;
    amountMicroUsdc: string;
    onChainReserveBeforeMicroUsdc: string;
    depositedDeficitMicroUsdc: string;
    splitterPda: string;
    reserveVaultAta: string;
    txSig: string | null;
  }> = [];
  const skipped: Array<{ topicType: string; topicKey: string; reason: string }> = [];
  const errors: Array<{ topicType: string; topicKey: string; error: string }> = [];

  if (body.migrateExisting) {
    // H-5: Include pools with `solanaSplitterPda != null` as well, because `ensurePrizePool`
    // stamps the deterministic PDA before `initialize_pool` has run on-chain.
    const candidatePools = await prisma.prizePool.findMany({
      where: {
        solanaBalanceMicroUsdc: { gt: BigInt(0) },
      },
      select: { id: true, topicType: true, topicKey: true },
      take: 100,
    });

    for (const candidate of candidatePools) {
      try {
        const outcome = await prisma.$transaction(
          async (tx) => {
            // L-V4-07: Per-pool advisory xact lock prevents concurrent double-deposit migrations
            const lockRows = await tx.$queryRaw<Array<{ locked: boolean }>>`
              SELECT pg_try_advisory_xact_lock(hashtext(${`admin-splitter-migrate:${candidate.id}`})) AS locked
            `;
            if (!lockRows[0]?.locked) {
              return { kind: "skipped" as const, reason: "locked_by_concurrent_migration" };
            }

            const pool = await tx.prizePool.findUnique({
              where: { id: candidate.id },
              select: {
                id: true,
                topicType: true,
                topicKey: true,
                dailyDistributionBps: true,
                solanaSplitterPda: true,
                solanaBalanceMicroUsdc: true,
              },
            });
            if (!pool || pool.solanaBalanceMicroUsdc <= BigInt(0)) {
              return { kind: "skipped" as const, reason: "already_migrated" };
            }

            // L-V4-07 & H-5: Inspect live on-chain PDA + reserve vault before deciding whether
            // this pool is already initialized or needs initialization / deficit deposit.
            const onChain = await fetchOnChainPrizePoolState(
              pool.topicType,
              pool.topicKey,
              null
            );
            if (pool.solanaSplitterPda && onChain?.exists) {
              return { kind: "skipped" as const, reason: "already_migrated" };
            }
            const onChainReserve = onChain?.reserveVaultBalance ?? BigInt(0);
            const deficit =
              pool.solanaBalanceMicroUsdc > onChainReserve
                ? pool.solanaBalanceMicroUsdc - onChainReserve
                : BigInt(0);

            let splitterPda: string;
            let reserveAuthorityPda: string;
            let reserveVaultAta: string;
            let txSig: string | null = null;

            if (deficit > BigInt(0)) {
              const res = await depositUsdcToSolanaMultiSplitterPool({
                topicType: pool.topicType,
                topicKey: pool.topicKey,
                dailyBps: pool.dailyDistributionBps,
                amountMicroUsdc: deficit,
                operator: null,
              });
              if (!res) {
                return { kind: "skipped" as const, reason: "operator_not_configured" };
              }
              splitterPda = res.splitterPda;
              reserveAuthorityPda = res.reserveAuthorityPda;
              reserveVaultAta = res.reserveVaultAta;
              txSig = res.txSig;
            } else {
              // Reserve vault already holds >= DB balance: only ensure PDA exists & backfill DB
              const res = await initializeSolanaMultiSplitterPool({
                topicType: pool.topicType,
                topicKey: pool.topicKey,
                dailyBps: pool.dailyDistributionBps,
                operator: null,
              });
              if (!res) {
                return { kind: "skipped" as const, reason: "operator_not_configured" };
              }
              splitterPda = res.splitterPda;
              reserveAuthorityPda = res.reserveAuthorityPda;
              reserveVaultAta = res.reserveVaultAta;
              txSig = res.txSig;
            }

            await tx.prizePool.update({
              where: { id: pool.id },
              data: {
                solanaSplitterPda: splitterPda,
                solanaReserveAddress: reserveAuthorityPda,
              },
            });

            return {
              kind: "migrated" as const,
              entry: {
                topicType: pool.topicType,
                topicKey: pool.topicKey,
                amountMicroUsdc: pool.solanaBalanceMicroUsdc.toString(),
                onChainReserveBeforeMicroUsdc: onChainReserve.toString(),
                depositedDeficitMicroUsdc: deficit.toString(),
                splitterPda,
                reserveVaultAta,
                txSig,
              },
            };
          },
          { timeout: 30_000 }
        );

        if (outcome.kind === "migrated") {
          migrated.push(outcome.entry);
        } else {
          skipped.push({
            topicType: candidate.topicType,
            topicKey: candidate.topicKey,
            reason: outcome.reason,
          });
        }
      } catch (err) {
        const safeErr = redactRpcError(err);
        console.error(
          `[admin/splitter/init] migration failed for ${candidate.topicType}:${candidate.topicKey}:`,
          safeErr
        );
        errors.push({
          topicType: candidate.topicType,
          topicKey: candidate.topicKey,
          error: safeErr,
        });
      }
    }
  }

  return withFirstPartyCors(
    NextResponse.json(
      {
        ok: true,
        programId: programIdStr,
        adminWallet: privySol.address,
        protocolConfigPda: configPda.toBase58(),
        configInitTxSig: initTxSig,
        migratedCount: migrated.length,
        migrated,
        skippedCount: skipped.length,
        skipped,
        errorCount: errors.length,
        errors,
      },
      { headers: { "Cache-Control": "private, no-store" } }
    ),
    origin
  );
}
