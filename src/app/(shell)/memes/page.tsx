import { Suspense } from "react";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { MemesBoardClient } from "@/components/memes-board-client";

export const dynamic = "force-dynamic";

export default function MemesPage() {
  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="memes" />
      <Suspense fallback={<p className="info-text p-4">Loading memes…</p>}>
        <MemesBoardClient />
      </Suspense>
    </AppShell>
  );
}

