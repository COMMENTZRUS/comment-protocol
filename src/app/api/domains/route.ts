import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { parseJsonObject } from "@/lib/api-helpers";
import { getUniqueMemberCountsByDomain } from "@/lib/domain-members";
import { normalizeHostnameInput, stripWww } from "@/lib/hostname";
import { getTopNewsAggregateMetrics } from "@/lib/prize-pools/topnews-aggregate";
import { linkWalletToUser } from "@/lib/protocol/identity";
import { redactRpcError } from "@/lib/protocol/rpc";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
  getSolanaPrizeTreasuryAddress,
  isValidPayoutChain,
  SOLANA_USDC_MINT,
  type PayoutChain,
} from "@/lib/prize-pools/config";
import {
  DuplicateDepositTxError,
  isDepositTxAlreadyUsed,
  lockDepositTxHash,
  recordDomainMintSeedInTx,
  settleDomainMintOnChainPostCommit,
  verifyDomainMintUsdcPayment,
  verifyUserOwnsDepositWallet,
} from "@/lib/prize-pools/service";
import {
  DOMAIN_MINT_FEE_MICRO_USDC,
  DOMAIN_MINT_MICRO_USDC,
  DOMAIN_MINT_POOL_SEED_MICRO_USDC,
  DOMAIN_MINT_TREASURY_BPS,
  DOMAIN_MINT_USDC,
} from "@/lib/domain-mint-payment";

export const maxDuration = 60;

function buildMintConfig() {
  return {
    mintUsdc: DOMAIN_MINT_USDC,
    mintMicroUsdc: DOMAIN_MINT_MICRO_USDC.toString(),
    poolSeedMicroUsdc: DOMAIN_MINT_POOL_SEED_MICRO_USDC.toString(),
    feeMicroUsdc: DOMAIN_MINT_FEE_MICRO_USDC.toString(),
    feeBps: DOMAIN_MINT_TREASURY_BPS,
    solanaTreasury: getSolanaPrizeTreasuryAddress(),
    solanaFeeAddress: getSolanaFeeAddress(),
    ethTreasury: getEthPrizeTreasuryAddress(),
    ethFeeAddress: getEthFeeAddress(),
    solanaUsdcMint: SOLANA_USDC_MINT,
    ethUsdcAddress: ETH_USDC_ADDRESS,
    ethChainId: ETH_PRIZE_CHAIN_ID,
  };
}

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`domains:get:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  if (req.nextUrl.searchParams.get("config") === "1") {
    return NextResponse.json(buildMintConfig(), {
      headers: {
        "Cache-Control": "public, s-maxage=300, stale-while-revalidate=3600",
        Vary: "Accept-Encoding",
      },
    });
  }

  const checkRaw = req.nextUrl.searchParams.get("check");
  if (checkRaw !== null) {
    const normalized = normalizeHostnameInput(checkRaw);
    if (!normalized) {
      return NextResponse.json(
        {
          valid: false,
          exists: false,
          hostname: null,
          error: "Enter a valid domain (e.g. example.com).",
          config: buildMintConfig(),
        },
        {
          status: 200,
          headers: {
            "Cache-Control": "private, no-store",
          },
        }
      );
    }
    const found = await prisma.domain.findUnique({
      where: { hostname: normalized },
      select: { id: true, hostname: true },
    });
    return NextResponse.json(
      {
        valid: true,
        exists: Boolean(found),
        hostname: normalized,
        config: buildMintConfig(),
      },
      {
        headers: {
          "Cache-Control": "private, no-store",
        },
      }
    );
  }

  const rawLimit = Number(req.nextUrl.searchParams.get("limit") ?? "200");
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(200, Math.trunc(rawLimit)))
    : 200;
  const rawOffset = Number(req.nextUrl.searchParams.get("offset") ?? "0");
  const offset = Number.isFinite(rawOffset)
    ? Math.max(0, Math.min(5_000, Math.trunc(rawOffset)))
    : 0;

  // H-V4-09: Prioritize minted domains (`creationTxSignature IS NOT NULL`) ordered by
  // pool balance descending so unauthenticated comment spam can never evict paid domains.
  const mintedTotal = await prisma.domain.count({
    where: { creationTxSignature: { not: null } },
  });

  const domains: Array<{
    id: string;
    hostname: string;
    pool: {
      memberCount: number;
      commentCount: number;
      dailyDistributionBps: number;
      prizePoolCents: number;
    } | null;
  }> = [];

  if (offset < mintedTotal) {
    const mintedRows = await prisma.domain.findMany({
      where: { creationTxSignature: { not: null } },
      orderBy: [{ pool: { prizePoolCents: "desc" } }, { hostname: "asc" }],
      include: { pool: true },
      skip: offset,
      take: limit,
    });
    domains.push(...mintedRows);
  }

  const remaining = limit - domains.length;
  if (remaining > 0) {
    const unmintedOffset = Math.max(0, offset - mintedTotal);
    const unmintedRows = await prisma.domain.findMany({
      where: { creationTxSignature: null },
      orderBy: [{ pool: { prizePoolCents: "desc" } }, { hostname: "asc" }],
      include: { pool: true },
      skip: unmintedOffset,
      take: remaining,
    });
    domains.push(...unmintedRows);
  }

  const [memberCounts, topNewsMetrics] = await Promise.all([
    getUniqueMemberCountsByDomain(domains),
    getTopNewsAggregateMetrics(),
  ]);
  const topNewsBoardsCents = Number(topNewsMetrics.totalMicroUsdc / BigInt(10000));
  return NextResponse.json(
    domains.map((d) => {
      const isTopNews = stripWww(d.hostname) === "topnews.network";
      const extraCents = isTopNews ? topNewsBoardsCents : 0;
      const baseMemberCount = memberCounts.get(d.id) ?? 0;
      return {
        id: d.id,
        hostname: d.hostname,
        pool: d.pool
          ? {
              memberCount: isTopNews
                ? Math.max(baseMemberCount, topNewsMetrics.memberCount)
                : baseMemberCount,
              commentCount: d.pool.commentCount,
              dailyDistributionBps: d.pool.dailyDistributionBps,
              prizePoolCents: d.pool.prizePoolCents + extraCents,
            }
          : null,
      };
    }),
    {
      headers: {
        // C-V4-12: Edge-cache public domain directory to reduce Neon read load
        "Cache-Control": "public, s-maxage=30, stale-while-revalidate=120",
        Vary: "Accept-Encoding",
      },
    }
  );
}

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`domains:post:${getClientIp(req)}`, 10, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await parseJsonObject(req);
  if (!body) {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (
    typeof body.hostname !== "string" ||
    typeof body.paymentSignature !== "string"
  ) {
    return NextResponse.json(
      { error: "Expected { hostname: string, paymentSignature: string, paymentChain?: 'solana' | 'ethereum' }" },
      { status: 400 }
    );
  }
  const payload = body as {
    hostname: string;
    paymentSignature: string;
    paymentChain?: unknown;
  };
  const host = normalizeHostnameInput(payload.hostname);
  const rawChain =
    typeof payload.paymentChain === "string"
      ? payload.paymentChain.trim().toLowerCase()
      : payload.paymentSignature.trim().startsWith("0x")
        ? "ethereum"
        : "solana";

  if (!isValidPayoutChain(rawChain)) {
    return NextResponse.json(
      { error: "paymentChain must be 'solana' or 'ethereum'." },
      { status: 400 }
    );
  }
  const paymentChain: PayoutChain = rawChain;
  const rawSig = payload.paymentSignature.trim();
  const paymentSignature =
    paymentChain === "ethereum" ? rawSig.toLowerCase() : rawSig;

  if (!host) {
    return NextResponse.json({ error: "Invalid hostname" }, { status: 400 });
  }
  if (!paymentSignature || paymentSignature.length > 140) {
    return NextResponse.json({ error: "Missing payment transaction hash" }, { status: 400 });
  }

  const existing = await prisma.domain.findUnique({
    where: { hostname: host },
    include: { pool: true },
  });
  if (existing && existing.creationTxSignature) {
    return NextResponse.json({ error: "Domain already exists" }, { status: 409 });
  }

  // Fast pre-check across ALL 4 deposit tables (re-checked atomically under advisory lock below)
  if (await isDepositTxAlreadyUsed(prisma, paymentSignature)) {
    return NextResponse.json(
      { error: "Payment transaction has already been used." },
      { status: 409 }
    );
  }

  const verification = await verifyDomainMintUsdcPayment({
    chain: paymentChain,
    txHash: paymentSignature,
  }).catch(() => ({
    ok: false as const,
    code: "not_confirmed" as const,
    error: "Temporary RPC error verifying USDC payment — please click Retry.",
  }));

  if (!verification.ok) {
    return NextResponse.json(
      { error: verification.error, code: verification.code },
      {
        status:
          verification.code === "not_confirmed"
            ? 202
            : verification.code === "misconfigured"
              ? 503
              : 402,
      }
    );
  }

  // C-9: Unconditionally require the authenticated user to own the on-chain donor wallet
  // so no third party can front-run or hijack another user's shared-treasury USDC deposit.
  const ownsDonor = await verifyUserOwnsDepositWallet(
    user,
    paymentChain,
    verification.donorAddress
  ).catch(() => false);
  if (!ownsDonor) {
    return NextResponse.json(
      { error: "This payment transaction was sent from a wallet that is not linked to your account." },
      { status: 403 }
    );
  }

  // L-V4-11: Use `linkWalletToUser` instead of raw `user.updateMany` so force-include
  // placeholder users holding `verification.donorAddress` are merged atomically.
  if (paymentChain === "solana" && !user.walletAddress && verification.donorAddress) {
    await linkWalletToUser(user.id, verification.donorAddress).catch(() => false);
  }

  class DomainAlreadyExistsError extends Error {
    constructor() {
      super("Domain already exists");
      this.name = "DomainAlreadyExistsError";
    }
  }

  // H-10 & H-V4-22: Serialize Domain claim/creation AND DB PrizePool / PrizePoolDonation /
  // RewardPool / ProtocolRevenueEvent creation INSIDE ONE atomic `$transaction` so
  // `creationTxSignature` can never be consumed without crediting the user's 96.5% pool seed!
  let domain;
  let seededNow = false;
  try {
    const txRes = await prisma.$transaction(async (tx) => {
      await lockDepositTxHash(tx, paymentSignature);
      if (await isDepositTxAlreadyUsed(tx, paymentSignature)) {
        throw new DuplicateDepositTxError("Payment transaction has already been used.");
      }

      const existingInTx = await tx.domain.findUnique({
        where: { hostname: host },
        include: { pool: true },
      });
      if (existingInTx?.creationTxSignature) {
        throw new DomainAlreadyExistsError();
      }

      let claimedDomain;
      if (existingInTx) {
        const claimed = await tx.domain.updateMany({
          where: { id: existingInTx.id, creationTxSignature: null },
          data: { creationTxSignature: paymentSignature },
        });
        if (claimed.count === 0) {
          throw new DomainAlreadyExistsError();
        }
        claimedDomain = await tx.domain.findUniqueOrThrow({
          where: { id: existingInTx.id },
          include: { pool: true },
        });
      } else {
        claimedDomain = await tx.domain.create({
          data: {
            hostname: host,
            creationTxSignature: paymentSignature,
            pool: {
              create: {
                memberCount: 0,
                commentCount: 0,
                dailyDistributionBps: 100,
                prizePoolCents: 0,
              },
            },
          },
          include: { pool: true },
        });
      }

      const seedInfo = await recordDomainMintSeedInTx(tx, {
        domainId: claimedDomain.id,
        hostname: claimedDomain.hostname,
        chain: verification.chain,
        txHash: verification.txHash,
        donorAddress: verification.donorAddress,
        poolSeedMicroUsdc: verification.poolSeedMicroUsdc,
        protocolFeeMicroUsdc: verification.protocolFeeMicroUsdc,
        feeSettledOnChain: verification.feeSettledOnChain,
        userId: user.id,
      });

      const refreshedDomain = await tx.domain.findUniqueOrThrow({
        where: { id: claimedDomain.id },
        include: { pool: true },
      });

      return { domain: refreshedDomain, seededNow: seedInfo.seededNow };
    });
    domain = txRes.domain;
    seededNow = txRes.seededNow;
  } catch (err) {
    if (err instanceof DuplicateDepositTxError) {
      return NextResponse.json(
        { error: "Payment transaction has already been used." },
        { status: 409 }
      );
    }
    if (err instanceof DomainAlreadyExistsError) {
      return NextResponse.json({ error: "Domain already exists" }, { status: 409 });
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json(
        { error: "Domain or payment transaction already exists" },
        { status: 409 }
      );
    }
    console.error("[api/domains] transaction error:", redactRpcError(err));
    return NextResponse.json({ error: "Failed to register domain." }, { status: 500 });
  }

  // Post-commit best-effort on-chain fee sweep & Solana Multi-Splitter vault forward.
  // DB accounting is already safely committed atomically above.
  const mintSplit = await settleDomainMintOnChainPostCommit({
    hostname: domain.hostname,
    chain: verification.chain,
    txHash: verification.txHash,
    poolSeedMicroUsdc: verification.poolSeedMicroUsdc,
    protocolFeeMicroUsdc: verification.protocolFeeMicroUsdc,
    feeSettledOnChain: verification.feeSettledOnChain,
    seededNow,
  }).catch((err) => {
    console.error("[api/domains] post-commit on-chain settlement deferred:", redactRpcError(err));
    return null;
  });

  const prizePool = await prisma.prizePool
    .findUnique({
      where: { topicType_topicKey: { topicType: "domain", topicKey: stripWww(domain.hostname) } },
    })
    .catch(() => null);

  return NextResponse.json(
    {
      id: domain.id,
      hostname: domain.hostname,
      pool: domain.pool,
      prizePool: prizePool
        ? {
            id: prizePool.id,
            topicType: prizePool.topicType,
            topicKey: prizePool.topicKey,
            dailyDistributionBps: prizePool.dailyDistributionBps,
            topN: prizePool.topN,
            solanaSplitterPda: prizePool.solanaSplitterPda,
            solanaReserveAddress: prizePool.solanaReserveAddress,
            ethSplitterAddress: prizePool.ethSplitterAddress,
            ethVaultAddress: prizePool.ethVaultAddress,
            onChainInitTxSig: mintSplit?.vaultForwardTxSig ?? null,
          }
        : null,
      mintSplit,
    },
    { status: 201 }
  );
}
