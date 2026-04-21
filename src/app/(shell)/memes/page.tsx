import { Suspense } from "react";
import { AppShell } from "@/components/app-shell";
import { MemesBoardClient } from "@/components/memes-board-client";

export const dynamic = "force-dynamic";

export default function MemesPage() {
  return (
    <AppShell wide>
      <Suspense fallback={<p className="info-text p-4">Loading memes…</p>}>
        <MemesBoardClient />
      </Suspense>
    </AppShell>
  );
}

