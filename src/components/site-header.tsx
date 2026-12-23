import Link from "next/link";
import { AuthButtons } from "@/components/auth-buttons";
import { ProfileUsernameBanner } from "@/components/profile-username-banner";
import { ServerPrivyBanner } from "@/components/server-privy-banner";

export function SiteHeader({
  bottomPrivacy = false,
}: {
  bottomPrivacy?: boolean;
}) {
  return (
    <header className="flex w-full min-w-0 flex-col gap-3">
      <ServerPrivyBanner />
      <div className="header-top-bar">
        <div className="card card--header">
          <Link href="/" className="block min-w-0">
            <h1 className="title break-words">
              Comment Protocol: A Universal Comment Layer for the Universe
            </h1>
          </Link>
        </div>
        <AuthButtons />
      </div>
      {bottomPrivacy ? (
        <div className="text-center">
          <Link href="/privacy" className="site-header-privacy-bottom">
            privacy
          </Link>
          <span className="mx-1.5 opacity-60">·</span>
          <Link href="/terms" className="site-header-privacy-bottom">
            terms
          </Link>
        </div>
      ) : null}
      <ProfileUsernameBanner />
    </header>
  );
}
