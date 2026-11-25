import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { PoolsExplorerClient } from "@/components/pools-explorer-client";

export const metadata: Metadata = {
  title: "Prize Pools — Comment Protocol",
  description:
    "Fund any domain or discussion topic in USDC (Solana or Ethereum) — 1% distributes daily to the Top 30 commenters.",
};

export const dynamic = "force-dynamic";

export default function PoolsPage() {
  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="pools" />
      <PoolsExplorerClient />
    </AppShell>
  );
}
