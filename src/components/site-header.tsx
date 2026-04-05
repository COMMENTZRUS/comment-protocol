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
        <Link href="/" className="block min-w-0">
          <h1 className="title">
            Comment Protocol: A Universal Comment Layer for the Universe
          </h1>
        </Link>
      </div>
      <ProfileUsernameBanner />
    </header>
  );
}
