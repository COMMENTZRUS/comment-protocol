import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { HowItWorks } from "@/components/how-it-works";
import { DomainTable } from "@/components/domain-table";
import { AddDomainForm } from "@/components/add-domain-form";
import { AppShell } from "@/components/app-shell";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default function Home() {
  return (
    <AppShell wide>
      <SiteHeader bottomPrivacy={false} />
      <NavPills active="domains" />
      <div className="home-top-row">
        <HowItWorks />
        <AddDomainForm />
      </div>
      <section id="domains" className="space-y-2">
        <h2 className="section-heading">Active domains</h2>
        <DomainTable />
      </section>
      <div className="home-bottom-privacy-wrap">
        <Link href="/faq" className="site-header-privacy-bottom">
          faq
        </Link>
        {" · "}
        <Link href="/whitepaper" className="site-header-privacy-bottom">
          whitepaper
        </Link>
        {" · "}
        <Link href="/privacy" className="site-header-privacy-bottom">
          privacy
        </Link>
      </div>
    </AppShell>
  );
}
