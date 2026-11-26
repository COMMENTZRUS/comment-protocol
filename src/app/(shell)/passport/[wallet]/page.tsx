import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import Link from "next/link";
import { getReputationPassport } from "@/lib/protocol/reputation";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ wallet: string }> };

export default async function PassportPage({ params }: Props) {
  const { wallet: raw } = await params;
  let wallet: string;
  try {
    wallet = decodeURIComponent(raw);
  } catch {
    notFound();
  }
  if (wallet.length < 32) notFound();

  const passport = await getReputationPassport(wallet);
  if (!passport) notFound();

  const topCategories = Object.entries(passport.categoryReputation)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);

  const solTips = Number(passport.totalTipsSolLamports) / 1e9;

  return (
    <AppShell wide>
      <SiteHeader bottomPrivacy={false} />
      <section style={{ maxWidth: 640 }}>
        <h1 className="section-heading">Reputation passport</h1>
        <p style={{ color: "#828282", fontSize: 14, marginTop: 8 }}>
          Cross-app trust profile — not a moderation panel.
        </p>

        <div style={{ marginTop: 20, fontFamily: "ui-monospace, monospace", wordBreak: "break-all" }}>
          {wallet}
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))",
            gap: 12,
            marginTop: 20,
          }}
        >
          {[
            { label: "Reputation", value: passport.protocolReputationScore },
            ...(passport.agentReputationScore > 0
              ? [{ label: "Agent reputation", value: passport.agentReputationScore }]
              : []),
            { label: "Comments", value: passport.commentCount },
            { label: "Humanity tier", value: passport.humanityTier },
            { label: "Tips received", value: passport.tipsReceived },
            { label: "Notes accepted", value: passport.helpfulNotesAccepted },
            { label: "Reports upheld", value: passport.reportsUpheld },
          ].map((s) => (
            <div key={s.label} style={{ border: "1px solid #e6e6e6", borderRadius: 4, padding: 12 }}>
              <div style={{ fontSize: 11, color: "#828282" }}>{s.label}</div>
              <div style={{ fontSize: 20, fontWeight: 600 }}>{s.value}</div>
            </div>
          ))}
        </div>

        <div style={{ marginTop: 20, fontSize: 14 }}>
          <p>
            Verified human:{" "}
            <strong>{passport.verifiedHuman ? "Yes" : "No"}</strong>
          </p>
          <p>
            On-chain profile:{" "}
            <strong>{passport.onChainProfileExists ? "Yes" : "No"}</strong>
          </p>
          {solTips > 0 ? (
            <p>
              Total SOL tips: <strong>{solTips.toFixed(4)}</strong>
            </p>
          ) : null}
          <p>
            Apps: <strong>{passport.appsUsed.join(", ") || "—"}</strong>
          </p>
        </div>

        {topCategories.length > 0 ? (
          <div style={{ marginTop: 20 }}>
            <h2 className="section-heading">Top categories</h2>
            <ul style={{ marginTop: 8 }}>
              {topCategories.map(([cat, score]) => (
                <li key={cat}>
                  {cat}: {score}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <p style={{ marginTop: 24, fontSize: 12, color: "#828282" }}>
          JSON:{" "}
          <Link href={`/api/v1/reputation/${encodeURIComponent(wallet)}`}>
            /api/v1/reputation/{wallet.slice(0, 8)}…
          </Link>
        </p>
      </section>
    </AppShell>
  );
}
