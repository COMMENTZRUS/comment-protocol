import { AirdropCta } from "@/components/airdrop-cta";

export function HowItWorks() {
  return (
    <div className="card card--info">
      <h2 className="info-heading">
        <span className="info-icon" aria-hidden>
          💡
        </span>
        How it Works:
      </h2>
      <p className="info-text">
        Comment protocol is a place where users can make $2 to $200 dollars a day
        providing commentary to those who seek it.
      </p>
      <p className="info-text-secondary">
        Each domain has its own thread tree and reward pool;{" "}
        <strong>1% of the pool is earmarked for daily</strong> distribution to
        participants (rules configurable as the protocol evolves).
      </p>
      <AirdropCta />
    </div>
  );
}
