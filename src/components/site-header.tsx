import Link from "next/link";
import { AuthButtons } from "@/components/auth-buttons";
import { ProfileUsernameBanner } from "@/components/profile-username-banner";
import { ServerPrivyBanner } from "@/components/server-privy-banner";

export function SiteHeader() {
  return (
    <header className="flex w-full flex-col gap-4">
      <ServerPrivyBanner />
      <div className="card card--header flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <Link href="/" className="min-w-0 flex-1">
          <h1 className="title">
            Comment Protocol: A Universal Comment Layer for the Universe
          </h1>
        </Link>
        <AuthButtons />
      </div>
      <ProfileUsernameBanner />
    </header>
  );
}
