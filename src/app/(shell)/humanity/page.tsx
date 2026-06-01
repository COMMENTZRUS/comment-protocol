import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { HumanityVerifyWidget } from "@/components/humanity-verify-widget";

export const metadata = {
  title: "Verify humanity — Comment Protocol",
};

export default function HumanityPage() {
  return (
    <AppShell wide>
      <SiteHeader bottomPrivacy={false} />
      <section style={{ maxWidth: 480 }}>
        <h1 className="section-heading">Verify humanity</h1>
        <p style={{ color: "#828282", fontSize: 14, marginTop: 8 }}>
          Optional World ID proof-of-human (tier 3). Unlocks verified-human filters across Comment Protocol apps.
        </p>
        <HumanityVerifyWidget />
      </section>
    </AppShell>
  );
}
