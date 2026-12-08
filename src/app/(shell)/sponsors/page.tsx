import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { AppShell } from "@/components/app-shell";
import { SponsorsClient } from "@/components/sponsors-client";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Domain Sponsors · Comment Protocol",
  description:
    "Verify domain ownership via DNS TXT, customize your official sponsor banner & pinned note, and fund a USDC prize pool for your commenters.",
};

export default async function SponsorsPage({
  searchParams,
}: {
  searchParams: Promise<{ domain?: string }>;
}) {
  const sp = await searchParams;
  const initialHostname = typeof sp.domain === "string" ? sp.domain.trim() : "";

  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="sponsors" />
      <SponsorsClient initialHostname={initialHostname} />
    </AppShell>
  );
}
