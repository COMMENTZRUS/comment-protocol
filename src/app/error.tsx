"use client";

import Link from "next/link";
import { useEffect } from "react";

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[Comment Protocol] Route error boundary caught:", error);
  }, [error]);

  return (
    <main className="mx-auto flex min-h-[70vh] max-w-xl flex-col items-center justify-center px-4 py-12">
      <div className="w-full rounded border-2 border-zinc-900 bg-white p-6 text-center shadow-[4px_4px_0_#18181b]">
        <p className="text-xs font-black uppercase tracking-wider text-zinc-500">
          Comment Protocol
        </p>
        <h1 className="mt-2 text-xl font-black text-zinc-900">
          Something went temporarily offline
        </h1>
        <p className="mt-2 text-sm text-zinc-700">
          We couldn&apos;t load this page right now. This is usually a brief
          database or network hiccup — please try again in a moment.
        </p>
        {error?.digest ? (
          <p className="mt-2 font-mono text-[11px] text-zinc-500">
            Reference: {error.digest}
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => reset()}
            className="cursor-pointer border-2 border-zinc-900 bg-zinc-900 px-4 py-2 text-xs font-black text-white shadow-[2px_2px_0_#18181b] hover:bg-zinc-800"
          >
            Retry
          </button>
          <Link
            href="/"
            className="border-2 border-zinc-900 bg-white px-4 py-2 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
          >
            Back to Home
          </Link>
        </div>
      </div>
    </main>
  );
}
