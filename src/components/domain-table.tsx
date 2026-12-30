import Link from "next/link";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getUniqueMemberCountsByDomain } from "@/lib/domain-members";
import { formatMicroUsdc, pctFromBps } from "@/lib/format";
import { stripWww } from "@/lib/hostname";
import { getTopNewsAggregateMetrics } from "@/lib/prize-pools/topnews-aggregate";

const IS_DEV = process.env.NODE_ENV !== "production";

function schemaMissingMessage() {
  if (!IS_DEV) {
    return (
      <div className="card card-warn text-center">
        Active domains are temporarily unavailable while storage finishes
        initializing. Please refresh in a moment.
      </div>
    );
  }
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

function degradedMessage() {
  return (
    <div className="card card-warn text-center">
      <p className="font-semibold text-zinc-900">
        Active domains are temporarily unavailable.
      </p>
      <p className="mt-1 text-xs text-zinc-700">
        The database is currently unreachable or busy. Please refresh in a moment.
      </p>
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
    [domains, prizePools] = await Promise.all([
      prisma.domain.findMany({
        orderBy: { hostname: "asc" },
        include: { pool: true },
        take: 200,
      }),
      prisma.prizePool
        .findMany({
          where: { topicType: "domain" },
          select: {
            topicKey: true,
            dailyDistributionBps: true,
            solanaBalanceMicroUsdc: true,
            ethBalanceMicroUsdc: true,
          },
          orderBy: [
            { solanaBalanceMicroUsdc: "desc" },
            { ethBalanceMicroUsdc: "desc" },
          ],
          take: 200,
        })
        .catch(() => []),
    ]);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2021") {
      return schemaMissingMessage();
    }
    console.error("[DomainTable] Failed to query domains:", e);
    return degradedMessage();
  }

  if (domains.length === 0) {
    return (
      <div className="card text-center">
        <p className="info-text">
          {IS_DEV ? (
            <>
              No domains yet. Run{" "}
              <code className="rounded bg-zinc-100 px-1 font-mono text-xs">
                npx prisma migrate deploy
              </code>{" "}
              then{" "}
              <code className="rounded bg-zinc-100 px-1 font-mono text-xs">
                npm run db:seed
              </code>
              .
            </>
          ) : (
            "No active domains yet. Mint the first domain thread above."
          )}
        </p>
      </div>
    );
  }

  const [memberCounts, topNewsMetrics] = await Promise.all([
    getUniqueMemberCountsByDomain(domains).catch((e) => {
      console.error("[DomainTable] getUniqueMemberCountsByDomain error:", e);
      return new Map<string, number>();
    }),
    getTopNewsAggregateMetrics().catch((e) => {
      console.error("[DomainTable] getTopNewsAggregateMetrics error:", e);
      return { totalMicroUsdc: BigInt(0), memberCount: 0 };
    }),
  ]);
  const topNewsBoardsMicroUsdc = topNewsMetrics.totalMicroUsdc;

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
      // Include all 27 TopNews board prize pools and registered TopNews members in topnews.network's row
      const isTopNews = stripWww(d.hostname) === "topnews.network";
      const extraBoardMicro = isTopNews ? topNewsBoardsMicroUsdc : BigInt(0);
      const displayMicroUsdc = baseMicroUsdc + extraBoardMicro;
      const dailyBps = pp?.dailyDistributionBps ?? p?.dailyDistributionBps ?? 100;
      const baseMemberCount = memberCounts.get(d.id) ?? 0;
      const memberCount = isTopNews
        ? Math.max(baseMemberCount, topNewsMetrics.memberCount)
        : baseMemberCount;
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
