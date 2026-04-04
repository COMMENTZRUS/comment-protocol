import Link from "next/link";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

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
    <div className="space-y-3">
      <div className="hidden grid-cols-[1fr_auto_auto_auto] gap-4 border-b border-zinc-400/50 pb-2 text-xs font-bold uppercase tracking-wider text-zinc-200 md:grid">
        <span className="flex items-center gap-1">
          <span aria-hidden>🌐</span> Domains
        </span>
        <span className="flex items-center gap-1">
          <span aria-hidden>📍</span> Locations
        </span>
        <span className="flex items-center gap-1">
          <span aria-hidden>✨</span> Stars
        </span>
        <span className="text-right">Pool</span>
      </div>
      <ul className="space-y-3">
        {domains.map((d) => (
          <li key={d.id}>
            <Link
              href={`/thread/${encodeURIComponent(d.hostname)}`}
              className="card block text-inherit no-underline transition hover:-translate-y-0.5 hover:shadow-[0_10px_28px_rgba(0,0,0,0.28)]"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <span className="font-bold text-zinc-900">{d.hostname}</span>
                <span className="text-xs text-zinc-500 md:hidden">Open thread →</span>
              </div>
              {d.pool ? (
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-600">
                  <span>{d.pool.memberCount.toLocaleString()} members</span>
                  <span>{d.pool.commentCount.toLocaleString()} comments</span>
                  <span className="font-semibold text-zinc-900">
                    {(d.pool.dailyDistributionBps / 100).toLocaleString()}% daily
                  </span>
                  <span className="font-bold text-emerald-700">
                    {(d.pool.prizePoolCents / 100).toLocaleString(undefined, {
                      style: "currency",
                      currency: "USD",
                    })}{" "}
                    prize pool
                  </span>
                </div>
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
