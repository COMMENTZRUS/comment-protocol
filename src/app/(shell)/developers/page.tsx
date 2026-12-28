import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { AppShell } from "@/components/app-shell";
import { DevelopersEmbedBuilder } from "@/components/developers-embed-builder";
import { prisma } from "@/lib/prisma";

export const revalidate = 60;

export const metadata = {
  title: "Developers, Embeds & Community Indexer · Comment Protocol",
  description:
    "Drop-in embeddable comment widgets, permanent Arweave + Solana Merkle proof APIs, censorship-resistant Force-Include endpoints, and the 1-command Community Indexer.",
};

export default async function DevelopersPage({
  searchParams,
}: {
  searchParams: Promise<{ domain?: string }>;
}) {
  const sp = await searchParams;
  const initialDomain = typeof sp.domain === "string" ? sp.domain.trim() : "";

  let suggestedDomains: string[] = [];
  try {
    const topDomains = await prisma.domain.findMany({
      select: { hostname: true },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    suggestedDomains = topDomains.map((d) => d.hostname);
  } catch (e) {
    console.error("[DevelopersPage] Failed to load suggested domains:", e);
  }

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
