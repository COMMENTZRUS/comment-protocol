import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { normalizeHostnameInput } from "@/lib/hostname";
import { verifyDomainMintPayment } from "@/lib/domain-mint-payment";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  provisionPrizePoolWithSplitter,
  seedPoolsFromDomainMint,
} from "@/lib/prize-pools/service";

export async function GET() {
  const domains = await prisma.domain.findMany({
    orderBy: { hostname: "asc" },
    include: { pool: true },
    take: 200,
  });
  return NextResponse.json(
    domains.map((d) => ({
      id: d.id,
      hostname: d.hostname,
      pool: d.pool
        ? {
            memberCount: d.pool.memberCount,
            commentCount: d.pool.commentCount,
            dailyDistributionBps: d.pool.dailyDistributionBps,
            prizePoolCents: d.pool.prizePoolCents,
          }
        : null,
    }))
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

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (
    typeof body !== "object" ||
    body === null ||
    typeof (body as { hostname?: unknown }).hostname !== "string" ||
    typeof (body as { paymentSignature?: unknown }).paymentSignature !== "string"
  ) {
    return NextResponse.json(
      { error: "Expected { hostname: string, paymentSignature: string }" },
      { status: 400 }
    );
  }
  const payload = body as { hostname: string; paymentSignature: string };
  const host = normalizeHostnameInput(payload.hostname);
  const paymentSignature = payload.paymentSignature.trim();
  if (!host) {
    return NextResponse.json({ error: "Invalid hostname" }, { status: 400 });
  }
  if (!paymentSignature) {
    return NextResponse.json({ error: "Missing payment signature" }, { status: 400 });
  }

  const existing = await prisma.domain.findUnique({ where: { hostname: host } });
  if (existing) {
    return NextResponse.json({ error: "Domain already exists" }, { status: 409 });
  }

  const reusedPayment = await prisma.domain.findFirst({
    where: { creationTxSignature: paymentSignature },
    select: { id: true },
  });
  if (reusedPayment) {
    return NextResponse.json({ error: "Payment signature already used" }, { status: 409 });
  }

  const paymentOk = await verifyDomainMintPayment(paymentSignature, user.walletAddress).catch(
    () => false
  );
  if (!paymentOk) {
    return NextResponse.json(
      { error: "Could not verify 4.20 SOL payment to mint this thread" },
      { status: 402 }
    );
  }

  let domain;
  try {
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
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json(
        { error: "Domain or payment signature already exists" },
        { status: 409 }
      );
    }
    throw err;
  }

  // Provision the domain's USDC Prize Pool & deploy/initialize its Multi-Splitter instance
  const { pool: prizePool, onChainInitTxSig } =
    await provisionPrizePoolWithSplitter("domain", domain.hostname, domain.hostname);

  // Auto-seed 50% (2.10 SOL) of the 4.20 SOL mint fee into this domain's prize pool (other 50% goes to treasury)
  const mintSplit = await seedPoolsFromDomainMint({
    hostname: domain.hostname,
    txSignature: paymentSignature,
    donorAddress: user.walletAddress ?? "solana-minter",
    userId: user.id,
  }).catch((err) => {
    console.error("[api/domains] mint pool auto-seed failed:", err);
    return null;
  });

  return NextResponse.json(
    {
      id: domain.id,
      hostname: domain.hostname,
      pool: domain.pool,
      prizePool: {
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
      },
      mintSplit,
    },
    { status: 201 }
  );
}
