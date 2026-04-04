import Link from "next/link";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

function schemaMissingMessage() {
  return (
    <p className="rounded border border-amber-600/50 bg-amber-950/60 px-4 py-6 text-center text-sm text-amber-100">
      Database tables are missing (Prisma{" "}
      <code className="rounded bg-black/30 px-1 font-mono text-xs">P2021</code>
      ). Apply the schema, then redeploy:
      <br />
      <span className="mt-3 block font-mono text-xs text-white/90">
        npx prisma migrate deploy
      </span>
      <span className="mt-2 block text-xs text-amber-200/80">
        Best: set <code className="rounded bg-black/30 px-1">DATABASE_URL</code> and run the
        command locally or let Vercel build run it (
        <code className="rounded bg-black/30 px-1">prisma migrate deploy</code> in{" "}
        <code className="rounded bg-black/30 px-1">npm run build</code>
        ). If you already ran the SQL in Neon, mark it applied with{" "}
        <code className="rounded bg-black/30 px-1 text-[10px] sm:text-xs">
          npx prisma migrate resolve --applied 20260404140000_init
        </code>
        .
      </span>
    </p>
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
      <p className="rounded border border-white/20 bg-black/40 px-4 py-6 text-center text-sm text-white/80">
        No domains yet. Run{" "}
        <code className="rounded bg-white/10 px-1 font-mono text-xs">
          npx prisma migrate deploy
        </code>{" "}
        then{" "}
        <code className="rounded bg-white/10 px-1 font-mono text-xs">
          npm run db:seed
        </code>
        .
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="hidden grid-cols-[1fr_auto_auto_auto] gap-4 border-b border-white/20 pb-2 text-xs font-semibold uppercase tracking-wider text-white/70 md:grid">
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
              className="block rounded border border-white/30 bg-white/95 p-3 shadow transition hover:border-violet-400/60 hover:shadow-md"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <span className="font-medium text-zinc-900">{d.hostname}</span>
                <span className="text-xs text-zinc-500 md:hidden">Open thread →</span>
              </div>
              {d.pool ? (
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-600">
                  <span>{d.pool.memberCount.toLocaleString()} members</span>
                  <span>{d.pool.commentCount.toLocaleString()} comments</span>
                  <span className="font-medium text-violet-700">
                    {(d.pool.dailyDistributionBps / 100).toLocaleString()}% daily
                  </span>
                  <span className="font-semibold text-emerald-600">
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
