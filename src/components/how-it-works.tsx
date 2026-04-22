"use client";

import { useEffect, useState } from "react";

const DISMISS_KEY = "cp_home_how_it_works_dismissed";

export function HowItWorks() {
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    try {
      if (window.localStorage.getItem(DISMISS_KEY) === "1") {
        setHidden(true);
      }
    } catch {
      // ignore storage issues
    }
  }, []);

  if (hidden) return null;

  function dismiss() {
    setHidden(true);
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
