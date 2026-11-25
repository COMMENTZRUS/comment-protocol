import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { getAppAnalytics } from "@/lib/protocol/analytics";
import Link from "next/link";

export const dynamic = "force-dynamic";

type Props = {
  searchParams: Promise<{ appId?: string; days?: string }>;
};

export default async function PublisherPage({ searchParams }: Props) {
  const params = await searchParams;
  const appId = params.appId?.trim() || "topnews";
  const days = Number(params.days ?? "30");
  const analytics = await getAppAnalytics(appId, Number.isFinite(days) ? days : 30);

  return (
    <AppShell wide>
      <SiteHeader bottomPrivacy={false} />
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
              defaultValue={String(analytics.periodDays)}
              style={{ marginLeft: 6, width: 64, padding: "4px 8px" }}
            />
          </label>
          <button type="submit" style={{ padding: "4px 12px", cursor: "pointer" }}>
            Refresh
          </button>
        </form>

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

        <p style={{ fontSize: 12, color: "#828282" }}>
          JSON API:{" "}
          <Link href={`/api/v1/apps/${encodeURIComponent(appId)}/analytics?days=${analytics.periodDays}`}>
            /api/v1/apps/{encodeURIComponent(appId)}/analytics
          </Link>
        </p>
      </section>
    </AppShell>
  );
}
