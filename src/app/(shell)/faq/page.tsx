import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { FaqAccordionClient } from "@/components/faq-accordion-client";
import "./faq.css";

export const metadata: Metadata = {
  title: "FAQ — Comment Protocol",
  description:
    "Illustrated plain-English FAQ explaining where Comment Protocol comments go, how often they seal on Solana & IPFS, daily 1% USDC prize pools, and how anyone can verify them.",
};

export default function FaqPage() {
  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="faq" />
      <FaqAccordionClient />
    </AppShell>
  );
}
