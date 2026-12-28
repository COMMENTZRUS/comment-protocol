import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { AppShell } from "@/components/app-shell";
import { getAppAnalytics } from "@/lib/protocol/analytics";

export const revalidate = 60;

type Props = {
  searchParams: Promise<{ appId?: string; days?: string }>;
};

export default async function PublisherPage({ searchParams }: Props) {
  const params = await searchParams;
  const appId = params.appId?.trim() || "topnews";
  const parsedDays = Number(params.days ?? "30");
  const safeDays = Number.isFinite(parsedDays)
    ? Math.max(1, Math.min(365, Math.floor(parsedDays)))
    : 30;
  let analytics: Awaited<ReturnType<typeof getAppAnalytics>> | null = null;
  try {
    analytics = await getAppAnalytics(appId, safeDays);
  } catch (e) {
    console.error("[PublisherPage] Failed to load app analytics:", e);
  }

  return (
    <AppShell wide>
      <SiteHeader bottomPrivacy={false} />
      <NavPills active="developers" />
      <section className="space-y-6" style={{ maxWidth: 720 }}>
        <div>
          <h1 className="section-heading">Publisher analytics</h1>
          <p style={{ color: "#828282", fontSize: 14, marginTop: 8 }}>
            Read-only dashboard for integrators. Moderation controls stay latent until Phase 3.
          </p>
        </div>

        <form method="get" style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <label>
            App ID{" "}
            <input name="appId" defaultValue={appId} style={{ marginLeft: 6, padding: "4px 8px" }} />
          </label>
          <label>
            Days{" "}
            <input
              name="days"
              type="number"
              min={1}
              max={365}
              defaultValue={String(analytics?.periodDays ?? safeDays)}
              style={{ marginLeft: 6, width: 64, padding: "4px 8px" }}
            />
          </label>
          <button type="submit" style={{ padding: "4px 12px", cursor: "pointer" }}>
            Refresh
          </button>
        </form>

        {!analytics ? (
          <div className="card card-warn text-left text-xs">
            Analytics are temporarily unavailable due to a brief database hiccup. Please refresh in a moment.
          </div>
        ) : (
          <>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))",
                gap: 12,
              }}
            >
              {[
                { label: "Comments", value: analytics.totalComments },
                { label: "Unique authors", value: analytics.uniqueAuthors },
                { label: "Verified human", value: analytics.verifiedHumanComments },
                { label: "On-chain committed", value: analytics.committedComments },
              ].map((stat) => (
                <div
                  key={stat.label}
                  style={{
                    border: "1px solid #e6e6e6",
                    borderRadius: 4,
                    padding: 12,
                  }}
                >
                  <div style={{ fontSize: 11, color: "#828282" }}>{stat.label}</div>
                  <div style={{ fontSize: 22, fontWeight: 600 }}>{stat.value}</div>
                </div>
              ))}
            </div>

            <div>
              <h2 className="section-heading">Top commenters</h2>
              {analytics.topCommenters.length === 0 ? (
                <p style={{ color: "#828282" }}>No comments in this period.</p>
              ) : (
                <ol style={{ marginTop: 8, paddingLeft: 20 }}>
                  {analytics.topCommenters.map((c) => (
                    <li key={c.wallet} style={{ marginBottom: 6 }}>
                      {c.username ?? `${c.wallet.slice(0, 8)}…`} — {c.commentCount} comments
                      {c.humanityTier >= 1 ? " · verified human" : ""}
                      {c.protocolReputationScore > 0 ? ` · rep ${c.protocolReputationScore}` : ""}
                    </li>
                  ))}
                </ol>
              )}
            </div>

            <div>
              <h2 className="section-heading">Top threads</h2>
              {analytics.topThreads.length === 0 ? (
                <p style={{ color: "#828282" }}>No root threads in this period.</p>
              ) : (
                <ol style={{ marginTop: 8, paddingLeft: 20 }}>
                  {analytics.topThreads.map((t) => (
                    <li key={t.targetHash} style={{ marginBottom: 6, wordBreak: "break-all" }}>
                      {t.targetId} — {t.commentCount} root comments
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </>
        )}

        <p style={{ fontSize: 12, color: "#828282" }}>
          JSON API:{" "}
          <a
            href={`/api/v1/apps/${encodeURIComponent(appId)}/analytics?days=${analytics?.periodDays ?? safeDays}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            /api/v1/apps/{encodeURIComponent(appId)}/analytics
          </a>
        </p>
      </section>
    </AppShell>
  );
}
