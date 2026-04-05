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
  embedded = false,
}: {
  hostname: string;
  pool: Pool | null;
  /** Top stripe inside a larger white panel (domain thread mock). */
  embedded?: boolean;
}) {
  const inner = !pool ? (
    <>
      <span className="font-bold text-zinc-900">{hostname}</span>
      <span className="text-zinc-500">— pool not configured</span>
    </>
  ) : (
    <>
      <span className="font-bold text-zinc-900">{hostname}</span>
      <span>
        <span className="text-zinc-500">Members</span>{" "}
        {pool.memberCount.toLocaleString()}
      </span>
      <span>
        <span className="text-zinc-500">Comments</span>{" "}
        {pool.commentCount.toLocaleString()}
      </span>
      <span className="font-semibold text-zinc-900">
        {pctFromBps(pool.dailyDistributionBps)}% daily
      </span>
      <span className="font-bold text-emerald-700">
        {formatUsd(pool.prizePoolCents)} prize pool
      </span>
    </>
  );

  const row = (
    <div className="flex flex-col gap-2 text-sm text-zinc-800 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-6 sm:gap-y-1">
      {inner}
    </div>
  );

  if (embedded) {
    return (
      <div className="border-b-2 border-zinc-900 bg-white px-4 py-3">
        <div className="mb-2">
          <span className="inline-flex w-fit items-center border-2 border-zinc-900 bg-lime-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-900">
            Domain thread
          </span>
        </div>
        {row}
        <p className="mt-2 text-xs text-zinc-500">
          Comments here attach to this hostname only — separate from map places and
          star objects.
        </p>
      </div>
    );
  }

  return <div className="card">{row}</div>;
}
