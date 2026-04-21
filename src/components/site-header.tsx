import Link from "next/link";
import { AuthButtons } from "@/components/auth-buttons";
import { ProfileUsernameBanner } from "@/components/profile-username-banner";
import { ServerPrivyBanner } from "@/components/server-privy-banner";

export function SiteHeader() {
  return (
    <header className="flex w-full flex-col gap-4">
      <AuthButtons />
      <ServerPrivyBanner />
      <div className="card card--header">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <Link href="/" className="block min-w-0 flex-1">
            <h1 className="title">
              Comment Protocol: A Universal Comment Layer for the Universe
            </h1>
          </Link>
          <span className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
            <Link
              href="/download"
              className="whitespace-nowrap text-sm font-extrabold text-blue-700 underline decoration-2 underline-offset-[3px] hover:text-blue-950"
            >
              Extension download
            </Link>
            <Link
              href="/privacy"
              className="whitespace-nowrap text-xs font-bold text-zinc-600 underline decoration-1 underline-offset-2 hover:text-zinc-900"
            >
              Privacy (draft)
            </Link>
          </span>
        </div>
      </div>
      <ProfileUsernameBanner />
    </header>
  );
}
