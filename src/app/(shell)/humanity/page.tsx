import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { HumanityVerifyWidget } from "@/components/humanity-verify-widget";

export const metadata = {
  title: "Proof of Humanity — Comment Protocol",
  description:
    "Verify you are a unique human with Humanity Protocol Hand Scan or Gitcoin / Human Passport to unlock Prize Pool payout eligibility and commenter badges.",
};

export default function HumanityPage() {
  return (
    <AppShell wide>
      <SiteHeader bottomPrivacy={false} />
      <NavPills active="domains" />
      <section className="mx-auto max-w-3xl space-y-4">
        <div className="card border-2 border-zinc-900 bg-white p-4">
          <h1 className="section-heading">Proof of Humanity</h1>
          <p className="mt-2 text-xs leading-relaxed text-zinc-600">
            Verify you are a unique human with either{" "}
            <strong className="text-zinc-900">
              🖐️ Humanity Protocol (palm scan)
            </strong>{" "}
            or{" "}
            <strong className="text-zinc-900">
              🪪 Gitcoin / Human Passport (score 20+)
            </strong>
            . After 100 total comments, Proof of Humanity keeps your account
            eligible for daily USDC Prize Pool payouts, unlocks verified-human
            thread filters &amp; collectible commenter badges, and syncs
            automatically across Comment Protocol, embedded widgets, and
            TopNews.
          </p>
        </div>

        <HumanityVerifyWidget returnTo="/humanity" />

        <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-600">
          <Link href="/profile" className="font-semibold underline hover:text-zinc-900">
            ← Back to Profile
          </Link>
          <Link href="/pools" className="font-semibold underline hover:text-zinc-900">
            View Prize Pools →
          </Link>
        </div>
      </section>
    </AppShell>
  );
}
