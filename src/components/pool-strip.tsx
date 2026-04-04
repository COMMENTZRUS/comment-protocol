type Pool = {
  memberCount: number;
  commentCount: number;
  dailyDistributionBps: number;
  prizePoolCents: number;
};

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

export function PoolStrip({
  hostname,
  pool,
}: {
  hostname: string;
  pool: Pool | null;
}) {
  if (!pool) {
    return (
      <div className="border border-white/40 bg-white/95 px-4 py-3 text-sm text-zinc-800">
        <span className="font-semibold">{hostname}</span> — pool not configured.
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2 border border-white/40 bg-white/95 px-4 py-3 text-sm text-zinc-800 shadow sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-6 sm:gap-y-1">
      <span className="font-semibold text-zinc-900">{hostname}</span>
      <span>
        <span className="text-zinc-500">Members</span>{" "}
        {pool.memberCount.toLocaleString()}
      </span>
      <span>
        <span className="text-zinc-500">Comments</span>{" "}
        {pool.commentCount.toLocaleString()}
      </span>
      <span className="font-medium text-violet-700">
        {pctFromBps(pool.dailyDistributionBps)}% daily
      </span>
      <span className="font-semibold text-emerald-600">
        {formatUsd(pool.prizePoolCents)} prize pool
      </span>
    </div>
  );
}
