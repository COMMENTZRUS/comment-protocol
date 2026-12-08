import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { AppShell } from "@/components/app-shell";
import { DevelopersEmbedBuilder } from "@/components/developers-embed-builder";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Developers & Embeddable Comments · Comment Protocol",
  description:
    "Drop-in embeddable comment widgets (<script> and <iframe>) with live USDC prize pools, Domain Sponsor banners, and CORS-enabled REST APIs.",
};

export default async function DevelopersPage({
  searchParams,
}: {
  searchParams: Promise<{ domain?: string }>;
}) {
  const sp = await searchParams;
  const initialDomain = typeof sp.domain === "string" ? sp.domain.trim() : "";

  const topDomains = await prisma.domain.findMany({
    select: { hostname: true },
    orderBy: { createdAt: "desc" },
    take: 10,
  });
  const suggestedDomains = topDomains.map((d) => d.hostname);

  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="developers" />
      <DevelopersEmbedBuilder
        initialDomain={initialDomain}
        suggestedDomains={suggestedDomains}
      />
    </AppShell>
  );
}
