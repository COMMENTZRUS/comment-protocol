import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { NavPills } from "@/components/nav-pills";
import { PrizePoolPanel } from "@/components/prize-pool-panel";

export const metadata: Metadata = {
  title: "Comment of the Year",
  description: "Comment Hall of Fame. Comment of the Year, 2026.",
};

export default function HallOfFamePage() {
  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="hall" />
      <section className="hall-of-fame" aria-labelledby="comment-of-the-year">
        <p className="hall-of-fame-kicker">Comment Hall of Fame</p>
        <h1 id="comment-of-the-year">Comment of the Year</h1>
        <div className="hall-of-fame-grid">
          <figure>
            <img
              src="/hall-of-fame/comment-of-the-year-2026.png"
              alt="2026 Comment of the Year plaque. The quote is “Globalism did not work,” from Howard Lutnick, Secretary of Commerce, in his January 20, 2026 address to the World Economic Forum."
              width={937}
              height={548}
            />
            <figcaption>
              <a href="https://solscan.io/token/D4hkNYJ6qTG69jmhDgPEqAsVWmBqqM8CuWhs19JbCiVJ">
                2026 permanent NFT
              </a>
            </figcaption>
          </figure>
        </div>
      </section>
      <div className="mt-4">
        <PrizePoolPanel
          topicType="topic"
          topicKey="hall-of-fame-og-collection"
          label="Hall of Fame & The OG Collection (30% of every domain mint)"
        />
      </div>
    </AppShell>
  );
}
