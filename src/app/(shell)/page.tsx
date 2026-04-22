import { SiteHeader } from "@/components/site-header";
import { HowItWorks } from "@/components/how-it-works";
import { DomainTable } from "@/components/domain-table";
import { AddDomainForm } from "@/components/add-domain-form";
import { AppShell } from "@/components/app-shell";
import { HomeSectionSelect } from "@/components/home-section-select";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default function Home() {
  return (
    <AppShell wide>
      <SiteHeader topPrivacy={false} bottomPrivacy={false} />
      <div className="home-top-row">
        <div className="home-top-left-col">
          <HowItWorks />
          <HomeSectionSelect />
        </div>
        <AddDomainForm />
      </div>
      <section id="domains" className="space-y-2">
        <h2 className="section-heading">Active domains</h2>
        <DomainTable />
      </section>
      <div className="home-bottom-privacy-wrap">
        <Link href="/privacy" className="site-header-privacy-bottom">
          privacy
        </Link>
      </div>
    </AppShell>
  );
}
