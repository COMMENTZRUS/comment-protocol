"use client";

import { useState, useSyncExternalStore } from "react";

const DISMISS_KEY = "cp_home_how_it_works_dismissed";

const emptySubscribe = () => () => {};

function readDismissed(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

export function HowItWorks() {
  const storedHidden = useSyncExternalStore(emptySubscribe, readDismissed, () => false);
  const [dismissedNow, setDismissedNow] = useState(false);

  if (storedHidden || dismissedNow) return null;

  function dismiss() {
    setDismissedNow(true);
    try {
      window.localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // ignore storage issues
    }
  }

  return (
    <div className="card card--info card--info-compact">
      <button
        type="button"
        className="how-it-works-close"
        aria-label="Dismiss how it works"
        onClick={dismiss}
      >
        x
      </button>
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
    </div>
  );
}
