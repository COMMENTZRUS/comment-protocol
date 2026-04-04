"use client";

export function AirdropCta() {
  return (
    <button
      type="button"
      className="cta"
      aria-label="Add me to the airdrop"
      onClick={() => {
        document.getElementById("add-domain")?.scrollIntoView({ behavior: "smooth" });
      }}
    >
      Add Me to the Airdrop
    </button>
  );
}
