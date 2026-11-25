/**
 * Top context bars for non-domain threads (places vs stars are separate comment spaces).
 */

export function PlaceThreadStrip({
  label,
  lat,
  lng,
}: {
  label: string | null | undefined;
  lat: number;
  lng: number;
}) {
  const title = label?.trim() || `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  return (
    <div className="border-b-2 border-zinc-900 bg-white px-4 py-3">
      <div className="flex flex-col gap-2 text-sm text-zinc-800 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4">
        <span className="inline-flex w-fit items-center border-2 border-zinc-900 bg-violet-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-900">
          Place thread
        </span>
        <span className="font-bold text-zinc-900">{title}</span>
        <span className="font-mono text-xs text-zinc-600">
          {lat.toFixed(6)}°, {lng.toFixed(6)}°
        </span>
      </div>
      <p className="mt-2 text-xs text-zinc-500">
        Comments here attach to this map pin only — not to any domain or star thread.
      </p>
    </div>
  );
}

type StarStripStar = {
  mainId: string;
  label?: string;
  simbadOid: string;
  raDeg: number;
  decDeg: number;
  otype: string;
};

export function StarThreadStrip({ star }: { star: StarStripStar }) {
  const isConstellation = star.simbadOid.startsWith("const:");
  const friendlyName =
    !isConstellation && star.label && star.label.trim() && star.label !== star.mainId
      ? star.label.trim()
      : null;
  return (
    <div className="border-b-2 border-zinc-900 bg-white px-4 py-3">
      <div className="flex flex-col gap-2 text-sm text-zinc-800 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4">
        <span className="inline-flex w-fit items-center border-2 border-zinc-900 bg-amber-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-900">
          {isConstellation ? "Constellation thread" : "Star thread"}
        </span>
        <span className="font-bold text-zinc-900">
          {friendlyName ? `${friendlyName} (${star.mainId})` : star.mainId}
        </span>
        <span className="text-xs text-zinc-600">
          {isConstellation ? "catalog id" : "SIMBAD oid"} <span className="font-mono">{star.simbadOid}</span>
          {star.otype ? ` · ${star.otype}` : ""}
        </span>
      </div>
      <p className="mt-1 font-mono text-[11px] text-zinc-500">
        ICRS RA {star.raDeg.toFixed(6)}°, Dec {star.decDeg.toFixed(6)}°
      </p>
      <p className="mt-2 text-xs text-zinc-500">
        Comments here attach to this object only — separate from domains and map
        places.
      </p>
    </div>
  );
}

export function ChainTxThreadStrip({
  chainId,
  chainName,
  txHash,
  summary,
}: {
  chainId: number;
  chainName: string;
  txHash: string;
  summary?: string;
}) {
  const short =
    txHash.length > 18 ? `${txHash.slice(0, 10)}…${txHash.slice(-6)}` : txHash;
  return (
    <div className="border-b-2 border-zinc-900 bg-white px-4 py-3">
      <div className="flex flex-col gap-2 text-sm text-zinc-800 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4">
        <span className="inline-flex w-fit items-center border-2 border-zinc-900 bg-sky-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-900">
          On-chain tx
        </span>
        <span className="font-bold text-zinc-900">{chainName}</span>
        <span className="font-mono text-xs text-zinc-600" title={txHash}>
          {short}
        </span>
        <span className="text-xs text-zinc-500">chain id {chainId}</span>
      </div>
      {summary?.trim() ? (
        <p className="mt-2 text-xs text-zinc-600">{summary.trim()}</p>
      ) : null}
      <p className="mt-2 text-xs text-zinc-500">
        Live fields load from a public JSON-RPC node; commentary is stored here only.
        Not financial advice.
      </p>
    </div>
  );
}

export function KalshiThreadStrip({
  ticker,
  title,
  eventTicker,
}: {
  ticker: string;
  title: string;
  eventTicker?: string;
}) {
  const head = title.trim() || ticker;
  return (
    <div className="border-b-2 border-zinc-900 bg-white px-4 py-3">
      <div className="flex flex-col gap-2 text-sm text-zinc-800 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4">
        <span className="inline-flex w-fit items-center border-2 border-zinc-900 bg-emerald-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-900">
          Kalshi market
        </span>
        <span className="font-bold text-zinc-900">{head}</span>
        <span className="font-mono text-xs text-zinc-600">{ticker}</span>
        {eventTicker ? (
          <span className="text-xs text-zinc-500">
            Event <span className="font-mono">{eventTicker}</span>
          </span>
        ) : null}
      </div>
      <p className="mt-2 text-xs text-zinc-500">
        Odds and prices are from Kalshi&apos;s public API; commentary is separate from
        trading. Not affiliated with Kalshi.
      </p>
    </div>
  );
}
