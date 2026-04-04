import { AirdropCta } from "@/components/airdrop-cta";

export function HowItWorks() {
  return (
    <div className="card card--info">
      <div className="flex gap-3">
        <span className="how-it-works-accent" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 className="info-heading text-base">How it Works:</h2>
          <p className="info-text mt-2">
            comment protocol is a place where users can make $2 to $200 dollars a day
            providing commentary to those who seek it.
          </p>
        </div>
      </div>
      <AirdropCta />
    </div>
  );
}
