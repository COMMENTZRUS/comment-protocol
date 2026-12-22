import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { FaqAccordionClient } from "@/components/faq-accordion-client";
import "./faq.css";

export const metadata: Metadata = {
  title: "FAQ — Comment Protocol",
  description:
    "Illustrated plain-English FAQ explaining Comment Protocol's ZK rollup stack: permanent Arweave storage, 10-minute Solana anchors, RISC Zero ZK proofs, the Light Node browser extension, and daily 1% USDC prize pools.",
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
