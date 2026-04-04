import Link from "next/link";
import { AuthButtons } from "@/components/auth-buttons";
import { ProfileUsernameBanner } from "@/components/profile-username-banner";

export function SiteHeader() {
  return (
    <header className="border-b border-white/10 bg-black/30 px-4 py-4 backdrop-blur-sm">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <Link href="/" className="max-w-xl">
          <h1 className="border border-white/80 bg-white px-3 py-2 text-sm font-semibold leading-snug text-zinc-900 shadow-[4px_4px_0_0_rgba(255,255,255,0.15)] sm:text-base">
            Comment Protocol: A Universal Comment Layer for the Universe.
          </h1>
        </Link>
        <AuthButtons />
      </div>
      <div className="mx-auto mt-4 w-full max-w-3xl">
        <ProfileUsernameBanner />
      </div>
    </header>
  );
}
