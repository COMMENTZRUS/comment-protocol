import Link from "next/link";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

function formatUsd(cents: number) {
  return (cents / 100).toLocaleString(undefined, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  });
}

function pctFromBps(bps: number) {
  return (bps / 100).toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
}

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
  try {
    domains = await prisma.domain.findMany({
      orderBy: { hostname: "asc" },
      include: { pool: true },
    });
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

  return (
    <ul className="domain-table-mock">
      {domains.map((d) => {
        const p = d.pool;
        return (
          <li key={d.id}>
            <Link
              href={`/thread/${encodeURIComponent(d.hostname)}`}
              className="domain-row-mock"
            >
              <span className="domain-row-host">{d.hostname}</span>
              {p ? (
                <>
                  <div className="col-span-full flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-700 md:hidden">
                    <span>{p.memberCount.toLocaleString()} members</span>
                    <span>{p.commentCount.toLocaleString()} comments</span>
                    <span>{pctFromBps(p.dailyDistributionBps)}% daily</span>
                    <span className="font-extrabold uppercase tracking-wide text-green-600">
                      {formatUsd(p.prizePoolCents)} prize pool
                    </span>
                  </div>
                  <div className="hidden md:contents">
                    <span className="text-zinc-800">
                      {p.memberCount.toLocaleString()} members
                    </span>
                    <span className="text-zinc-800">
                      {p.commentCount.toLocaleString()} comments
                    </span>
                    <span className="text-zinc-800">
                      {pctFromBps(p.dailyDistributionBps)}% daily
                    </span>
                    <span className="domain-row-prize">
                      {formatUsd(p.prizePoolCents)} prize pool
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
          </li>
        );
      })}
    </ul>
  );
}
