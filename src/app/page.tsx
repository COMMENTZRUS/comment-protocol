import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { HowItWorks } from "@/components/how-it-works";
import { DomainTable } from "@/components/domain-table";
import { AddDomainForm } from "@/components/add-domain-form";

export const dynamic = "force-dynamic";

export default function Home() {
  return (
    <div className="flex min-h-full flex-col">
      <SiteHeader />
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-4 py-8">
        <NavPills active="domains" />
        <HowItWorks />
        <AddDomainForm />
        <section id="domains" className="space-y-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-white/60">
            Domains
          </h2>
          <DomainTable />
        </section>
      </main>
    </div>
  );
}
