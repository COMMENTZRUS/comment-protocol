import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { getAuthedDbUser } from "@/lib/auth-user";
import { formatTxtRecordValue, getTxtRecordHosts } from "@/lib/domain-sponsor";
import { stripWww } from "@/lib/hostname";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`sponsors:list:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const authHeader = req.headers.get("authorization");
  const authedUser = authHeader ? await getAuthedDbUser(authHeader) : null;

  const [verifiedRows, myRows] = await Promise.all([
    prisma.domainSponsor.findMany({
      where: { verified: true },
      include: {
        domain: {
          include: {
            pool: true,
            _count: { select: { comments: true } },
          },
        },
        owner: {
          select: { id: true, username: true },
        },
      },
      orderBy: [{ verifiedAt: "desc" }, { createdAt: "desc" }],
      take: 100,
    }),
    authedUser
      ? prisma.domainSponsor.findMany({
          where: { ownerUserId: authedUser.id },
          include: {
            domain: {
              include: {
                pool: true,
                _count: { select: { comments: true } },
              },
            },
          },
          orderBy: [{ verified: "desc" }, { updatedAt: "desc" }],
          take: 50,
        })
      : Promise.resolve([]),
  ]);

  const allHostCandidates = new Set<string>();
  for (const row of verifiedRows) {
    allHostCandidates.add(row.hostname);
    allHostCandidates.add(`www.${row.hostname}`);
    allHostCandidates.add(row.domain.hostname);
  }
  for (const row of myRows) {
    allHostCandidates.add(row.hostname);
    allHostCandidates.add(`www.${row.hostname}`);
    allHostCandidates.add(row.domain.hostname);
  }

  const pools =
    allHostCandidates.size > 0
      ? await prisma.prizePool.findMany({
          where: {
            topicType: "domain",
            topicKey: { in: Array.from(allHostCandidates) },
          },
        })
      : [];

  const poolByApex = new Map<
    string,
    { balanceMicroUsdc: bigint; dailyPayoutMicroUsdc: bigint }
  >();
  for (const p of pools) {
    const apex = stripWww(p.topicKey);
    const bal = p.solanaBalanceMicroUsdc + p.ethBalanceMicroUsdc;
    const daily = (bal * BigInt(p.dailyDistributionBps)) / BigInt(10000);
    const prev = poolByApex.get(apex);
    if (!prev || bal > prev.balanceMicroUsdc) {
      poolByApex.set(apex, { balanceMicroUsdc: bal, dailyPayoutMicroUsdc: daily });
    }
  }

  const sponsors = verifiedRows.map((row) => {
    const pool = poolByApex.get(row.hostname);
    return {
      id: row.id,
      hostname: row.hostname,
      domainHostname: row.domain.hostname,
      brandName: row.brandName || row.hostname,
      description: row.description,
      ctaLabel: row.ctaLabel,
      ctaUrl: row.ctaUrl,
      pinnedNote: row.pinnedNote,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      ownerUsername: row.owner.username,
      commentCount: Math.max(
        row.domain.pool?.commentCount ?? 0,
        row.domain._count.comments
      ),
      poolBalanceMicroUsdc: (pool?.balanceMicroUsdc ?? BigInt(0)).toString(),
      dailyPayoutMicroUsdc: (pool?.dailyPayoutMicroUsdc ?? BigInt(0)).toString(),
    };
  });

  const myClaims = myRows.map((row) => {
    const pool = poolByApex.get(row.hostname);
    const [txtHost, fallbackTxtHost] = getTxtRecordHosts(row.hostname);
    return {
      id: row.id,
      hostname: row.hostname,
      domainHostname: row.domain.hostname,
      verified: row.verified,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      brandName: row.brandName,
      description: row.description,
      ctaLabel: row.ctaLabel,
      ctaUrl: row.ctaUrl,
      pinnedNote: row.pinnedNote,
      txtHost,
      fallbackTxtHost,
      txtValue: formatTxtRecordValue(row.verificationToken),
      commentCount: Math.max(
        row.domain.pool?.commentCount ?? 0,
        row.domain._count.comments
      ),
      poolBalanceMicroUsdc: (pool?.balanceMicroUsdc ?? BigInt(0)).toString(),
    };
  });

  return applyEdgeCacheHeaders(
    NextResponse.json({
      sponsors,
      myClaims,
    }),
    req,
    "public, s-maxage=60, stale-while-revalidate=300"
  );
}
