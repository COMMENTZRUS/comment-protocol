import Link from "next/link";

export type VerifiedSponsorBannerData = {
  hostname: string;
  brandName: string;
  description: string;
  ctaLabel: string;
  ctaUrl: string;
  pinnedNote: string;
  verifiedAt?: string | null;
};

export function DomainSponsorBanner({
  sponsor,
  compact = false,
}: {
  sponsor: VerifiedSponsorBannerData;
  compact?: boolean;
}) {
  const displayName = sponsor.brandName.trim() || sponsor.hostname;
  const hasCta = Boolean(sponsor.ctaLabel.trim() && sponsor.ctaUrl.startsWith("https://"));
  const hasPinnedNote = Boolean(sponsor.pinnedNote.trim());

  return (
    <div
      className={
        compact
          ? "border-b-2 border-zinc-900 bg-emerald-50/90 px-3 py-2.5 text-zinc-900"
          : "border-b-2 border-zinc-900 bg-emerald-50/90 px-3 py-3 sm:px-4 sm:py-3.5 text-zinc-900"
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded border border-emerald-700 bg-emerald-700 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
              ✓ Verified Domain Sponsor
            </span>
            <span className="text-sm font-bold text-zinc-900 break-words">
              {displayName}
            </span>
            {displayName.toLowerCase() !== sponsor.hostname.toLowerCase() && (
              <span className="font-mono text-xs text-zinc-600 break-all">
                {sponsor.hostname}
              </span>
            )}
          </div>
          {sponsor.description.trim() && (
            <p className="mt-1.5 text-xs sm:text-sm leading-relaxed text-zinc-800 break-words">
              {sponsor.description}
            </p>
          )}
        </div>
        {hasCta && (
          <a
            href={sponsor.ctaUrl}
            target="_blank"
            rel="noopener noreferrer ugc"
            className="inline-flex shrink-0 items-center gap-1 rounded border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_0_#18181b] transition hover:bg-amber-100"
          >
            {sponsor.ctaLabel} <span aria-hidden>↗</span>
          </a>
        )}
      </div>

      {hasPinnedNote && (
        <div className="mt-2.5 rounded border border-emerald-800/30 bg-white/90 px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-800">
              📌 Official Pinned Message from {displayName}
            </span>
            {!compact && (
              <Link
                href="/sponsors"
                className="text-[10px] font-semibold text-zinc-500 underline hover:text-zinc-900"
              >
                Sponsor settings
              </Link>
            )}
          </div>
          <p className="whitespace-pre-wrap text-xs sm:text-sm leading-relaxed text-zinc-800 break-words">
            {sponsor.pinnedNote}
          </p>
        </div>
      )}
    </div>
  );
}
