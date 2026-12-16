import Link from "next/link";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getUniqueMemberCountsByDomain } from "@/lib/domain-members";
import { formatMicroUsdc, pctFromBps } from "@/lib/format";
import { extractApexHostFromTarget, stripWww } from "@/lib/hostname";
import { getTopNewsBoardPoolsTotalMicroUsdc } from "@/lib/prize-pools/topnews-aggregate";

function schemaMissingMessage() {
  return (
    <div className="card card-warn text-center">
      Database tables are missing (Prisma{" "}
      <code className="rounded bg-amber-200/80 px-1 font-mono">P2021</code>). Apply the
      schema, then redeploy:
      <span className="mt-3 block font-mono text-xs">npx prisma migrate deploy</span>
      <span className="mt-2 block text-xs opacity-90">
        Best: set <code className="rounded bg-amber-200/60 px-1">DATABASE_URL</code> and run
        the command locally or let Vercel build run it. If you already ran the SQL in Neon,
        mark it applied with{" "}
        <code className="rounded bg-amber-200/60 px-1 text-[10px] sm:text-xs">
          npx prisma migrate resolve --applied 20260404140000_init
        </code>
        .
      </span>
    </div>
  );
}

export async function DomainTable() {
  let domains: Awaited<
    ReturnType<typeof prisma.domain.findMany<{ include: { pool: true } }>>
  >;
  let prizePools: Array<{
    topicKey: string;
    dailyDistributionBps: number;
    solanaBalanceMicroUsdc: bigint;
    ethBalanceMicroUsdc: bigint;
  }> = [];

  try {
    domains = await prisma.domain.findMany({
      orderBy: { hostname: "asc" },
      include: { pool: true },
    });

    // Ensure any domain touched by browser extension comments exists on `/` with a $0.00 pool
    const extRows = await prisma.protocolComment
      .findMany({
        where: {
          appId: "extension",
          hidden: false,
          targetType: { in: ["url", "domain"] },
        },
        select: { targetType: true, targetId: true },
        take: 500,
      })
      .catch(() => []);

    if (extRows.length > 0) {
      const existingApex = new Set(
        domains.map((d) => stripWww(d.hostname))
      );
      const missingCounts = new Map<string, number>();
      for (const r of extRows) {
        const apex = extractApexHostFromTarget(r.targetType, r.targetId);
        if (!apex || existingApex.has(apex)) continue;
        missingCounts.set(apex, (missingCounts.get(apex) ?? 0) + 1);
      }
      if (missingCounts.size > 0) {
        for (const [host, count] of missingCounts.entries()) {
          try {
            const created = await prisma.domain.create({
              data: {
                hostname: host,
                creationTxSignature: null,
                pool: {
                  create: {
                    memberCount: 0,
                    commentCount: count,
                    dailyDistributionBps: 100,
                    prizePoolCents: 0,
                  },
                },
              },
              include: { pool: true },
            });
            domains.push(created);
          } catch {
            /* ignore race if created concurrently */
          }
        }
      }
    }

    prizePools = await prisma.prizePool
      .findMany({
        where: { topicType: "domain" },
        select: {
          topicKey: true,
          dailyDistributionBps: true,
          solanaBalanceMicroUsdc: true,
          ethBalanceMicroUsdc: true,
        },
      })
      .catch(() => []);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2021") {
      return schemaMissingMessage();
    }
    throw e;
  }

  if (domains.length === 0) {
    return (
      <div className="card text-center">
        <p className="info-text">
          No domains yet. Run{" "}
          <code className="rounded bg-zinc-100 px-1 font-mono text-xs">
            npx prisma migrate deploy
          </code>{" "}
          then{" "}
          <code className="rounded bg-zinc-100 px-1 font-mono text-xs">npm run db:seed</code>.
        </p>
      </div>
    );
  }

  const [memberCounts, topNewsBoardsMicroUsdc] = await Promise.all([
    getUniqueMemberCountsByDomain(domains),
    getTopNewsBoardPoolsTotalMicroUsdc(),
  ]);

  const prizeByHost = new Map(
    prizePools.map((pp) => [pp.topicKey.toLowerCase(), pp])
  );

  const enriched = domains
    .map((d) => {
      const p = d.pool;
      const pp = prizeByHost.get(d.hostname.toLowerCase());
      const liveMicroUsdc = pp
        ? pp.solanaBalanceMicroUsdc + pp.ethBalanceMicroUsdc
        : BigInt(p?.prizePoolCents ?? 0) * BigInt(10000);
      const fallbackMicro = BigInt(p?.prizePoolCents ?? 0) * BigInt(10000);
      const baseMicroUsdc =
        liveMicroUsdc > fallbackMicro ? liveMicroUsdc : fallbackMicro;
      // Include all 27 TopNews board prize pools in topnews.network's Websites row total
      const extraBoardMicro =
        stripWww(d.hostname) === "topnews.network" ? topNewsBoardsMicroUsdc : BigInt(0);
      const displayMicroUsdc = baseMicroUsdc + extraBoardMicro;
      const dailyBps = pp?.dailyDistributionBps ?? p?.dailyDistributionBps ?? 100;
      const memberCount = memberCounts.get(d.id) ?? 0;
      return {
        domain: d,
        memberCount,
        commentCount: p?.commentCount ?? 0,
        dailyBps,
        displayMicroUsdc,
        configured: Boolean(p || pp || extraBoardMicro > BigInt(0)),
      };
    })
    .sort((a, b) => {
      if (b.displayMicroUsdc !== a.displayMicroUsdc) {
        return b.displayMicroUsdc > a.displayMicroUsdc ? 1 : -1;
      }
      if (b.commentCount !== a.commentCount) {
        return b.commentCount - a.commentCount;
      }
      return a.domain.hostname.localeCompare(b.domain.hostname);
    });

  return (
    <ul className="domain-table-mock">
      {enriched.map(({ domain: d, memberCount, commentCount, dailyBps, displayMicroUsdc, configured }) => (
        <li key={d.id} className="flex min-w-0 items-stretch gap-2">
          <Link
            href={`/thread/${encodeURIComponent(d.hostname)}`}
            className="domain-row-mock min-w-0 flex-1"
          >
            <span className="domain-row-host">{d.hostname}</span>
            {configured ? (
              <>
                <div className="col-span-full flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-700 md:hidden">
                  <span>
                    {memberCount.toLocaleString()}{" "}
                    {memberCount === 1 ? "member" : "members"}
                  </span>
                  <span>
                    {commentCount.toLocaleString()}{" "}
                    {commentCount === 1 ? "comment" : "comments"}
                  </span>
                  <span>{pctFromBps(dailyBps)}% daily</span>
                  <span className="font-extrabold uppercase tracking-wide text-green-600">
                    {formatMicroUsdc(displayMicroUsdc)} prize pool
                  </span>
                </div>
                <div className="hidden md:contents">
                  <span className="text-zinc-800">
                    {memberCount.toLocaleString()}{" "}
                    {memberCount === 1 ? "member" : "members"}
                  </span>
                  <span className="text-zinc-800">
                    {commentCount.toLocaleString()}{" "}
                    {commentCount === 1 ? "comment" : "comments"}
                  </span>
                  <span className="text-zinc-800">
                    {pctFromBps(dailyBps)}% daily
                  </span>
                  <span className="domain-row-prize">
                    {formatMicroUsdc(displayMicroUsdc)} prize pool
                  </span>
                </div>
              </>
            ) : (
              <>
                <p className="col-span-full text-sm text-zinc-500 md:hidden">
                  Pool not configured
                </p>
                <div className="hidden md:contents">
                  <span className="text-zinc-400">—</span>
                  <span className="text-zinc-400">—</span>
                  <span className="text-zinc-400">—</span>
                  <span className="domain-row-prize !text-zinc-500">Pool n/a</span>
                </div>
              </>
            )}
          </Link>
          <Link
            href={`/thread/${encodeURIComponent(d.hostname)}?donate=1`}
            title={`Donate USDC to ${d.hostname} prize pool`}
            aria-label={`Donate USDC to ${d.hostname} prize pool`}
            className="inline-flex shrink-0 items-center justify-center rounded-md border-2 border-zinc-900 bg-green-500 px-3 text-xl font-black leading-none text-white shadow-[2px_2px_0_#18181b] transition hover:bg-green-600"
          >
            +
          </Link>
        </li>
      ))}
    </ul>
  );
}
