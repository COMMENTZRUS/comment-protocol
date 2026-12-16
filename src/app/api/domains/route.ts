import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { parseJsonObject } from "@/lib/api-helpers";
import { getUniqueMemberCountsByDomain } from "@/lib/domain-members";
import { normalizeHostnameInput, stripWww } from "@/lib/hostname";
import { getTopNewsBoardPoolsTotalMicroUsdc } from "@/lib/prize-pools/topnews-aggregate";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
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
  provisionPrizePoolWithSplitter,
  seedPoolsFromDomainMint,
  verifyDomainMintUsdcPayment,
} from "@/lib/prize-pools/service";
import {
  DOMAIN_MINT_FEE_MICRO_USDC,
  DOMAIN_MINT_MICRO_USDC,
  DOMAIN_MINT_POOL_SEED_MICRO_USDC,
  DOMAIN_MINT_TREASURY_BPS,
  DOMAIN_MINT_USDC,
} from "@/lib/domain-mint-payment";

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
  if (req.nextUrl.searchParams.get("config") === "1") {
    return NextResponse.json(buildMintConfig());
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
        { status: 200 }
      );
    }
    const found = await prisma.domain.findUnique({
      where: { hostname: normalized },
      select: { id: true, hostname: true },
    });
    return NextResponse.json({
      valid: true,
      exists: Boolean(found),
      hostname: normalized,
      config: buildMintConfig(),
    });
  }

  const domains = await prisma.domain.findMany({
    orderBy: { hostname: "asc" },
    include: { pool: true },
    take: 200,
  });
  const [memberCounts, topNewsBoardsMicroUsdc] = await Promise.all([
    getUniqueMemberCountsByDomain(domains),
    getTopNewsBoardPoolsTotalMicroUsdc(),
  ]);
  const topNewsBoardsCents = Number(topNewsBoardsMicroUsdc / BigInt(10000));
  return NextResponse.json(
    domains.map((d) => {
      const extraCents =
        stripWww(d.hostname) === "topnews.network" ? topNewsBoardsCents : 0;
      return {
        id: d.id,
        hostname: d.hostname,
        pool: d.pool
          ? {
              memberCount: memberCounts.get(d.id) ?? 0,
              commentCount: d.pool.commentCount,
              dailyDistributionBps: d.pool.dailyDistributionBps,
              prizePoolCents: d.pool.prizePoolCents + extraCents,
            }
          : null,
      };
    })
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

  // Prevent tx replay across Domain mints, PrizePoolDonations, and UserWalletLedger
  const [reusedDomainTx, reusedDonationTx, reusedWalletTx] = await Promise.all([
    prisma.domain.findFirst({
      where: { creationTxSignature: paymentSignature },
      select: { id: true },
    }),
    prisma.prizePoolDonation.findFirst({
      where: {
        OR: [
          { txHash: paymentSignature },
          { txHash: `${paymentSignature}:domain-seed` },
        ],
      },
      select: { id: true },
    }),
    prisma.userWalletLedger.findUnique({
      where: { txHash: paymentSignature },
      select: { id: true },
    }),
  ]);
  if (reusedDomainTx || reusedDonationTx || reusedWalletTx) {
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

  // Only persist a Solana wallet onto User if currently unset AND verified as owned by this Privy user.
  // Never overwrite an already-bound address or bind an unverified donor address.
  if (paymentChain === "solana" && !user.walletAddress && verification.donorAddress) {
    const ownsDonor = await verifyPrivyUserOwnsSolanaWallet(
      user.privyDid,
      verification.donorAddress
    ).catch(() => false);
    if (ownsDonor) {
      await prisma.user
        .updateMany({
          where: { id: user.id, walletAddress: null },
          data: { walletAddress: verification.donorAddress },
        })
        .catch(() => {});
    }
  }

  let domain;
  try {
    if (existing) {
      const claimed = await prisma.domain.updateMany({
        where: { id: existing.id, creationTxSignature: null },
        data: { creationTxSignature: paymentSignature },
      });
      if (claimed.count === 0) {
        return NextResponse.json({ error: "Domain already exists" }, { status: 409 });
      }
      if (!existing.pool) {
        await prisma.rewardPool
          .create({
            data: {
              domainId: existing.id,
              memberCount: 0,
              commentCount: 0,
              dailyDistributionBps: 100,
              prizePoolCents: 0,
            },
          })
          .catch(() => {});
      }
      domain = await prisma.domain.findUniqueOrThrow({
        where: { id: existing.id },
        include: { pool: true },
      });
    } else {
      domain = await prisma.domain.create({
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
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json(
        { error: "Domain or payment transaction already exists" },
        { status: 409 }
      );
    }
    throw err;
  }

  // Provision the domain's USDC Prize Pool (on Solana mints, bundle initialize_pool + deposit_usdc
  // into ONE atomic tx inside seedPoolsFromDomainMint right below).
  // Guard errors so a transient RPC failure after domain creation does not 500-lockout the user.
  let prizePoolProvision: Awaited<ReturnType<typeof provisionPrizePoolWithSplitter>> | null = null;
  try {
    prizePoolProvision = await provisionPrizePoolWithSplitter(
      "domain",
      domain.hostname,
      domain.hostname,
      { deferOnChainInit: verification.chain === "solana" }
    );
  } catch (err) {
    console.error("[api/domains] prize pool provisioning failed:", err);
  }

  // Auto-seed 96.5% directly into this domain's prize pool and record 3.5% protocol revenue
  const mintSplit = await seedPoolsFromDomainMint({
    hostname: domain.hostname,
    chain: verification.chain,
    txHash: verification.txHash,
    donorAddress: verification.donorAddress,
    poolSeedMicroUsdc: verification.poolSeedMicroUsdc,
    protocolFeeMicroUsdc: verification.protocolFeeMicroUsdc,
    feeSettledOnChain: verification.feeSettledOnChain,
    userId: user.id,
  }).catch((err) => {
    console.error("[api/domains] mint pool auto-seed failed:", err);
    return null;
  });

  const prizePool = prizePoolProvision?.pool ?? null;
  const onChainInitTxSig = prizePoolProvision?.onChainInitTxSig ?? null;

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
            onChainInitTxSig,
          }
        : null,
      mintSplit,
    },
    { status: 201 }
  );
}
