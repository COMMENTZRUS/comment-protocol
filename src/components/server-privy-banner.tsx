"use client";

import { useEffect, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import { getPrivyStatus } from "@/lib/privy-status-client";

export function ServerPrivyBanner() {
  const { privyClientConfigured } = useAppAuth();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!privyClientConfigured) return;
    let active = true;
    void getPrivyStatus().then((s) => {
      if (active && s && !s.serverSecretConfigured) setVisible(true);
    });
    return () => {
      active = false;
    };
  }, [privyClientConfigured]);

  if (!visible) return null;

  if (process.env.NODE_ENV === "production") {
    return (
      <div className="card card-warn text-left text-sm">
        <strong className="font-bold text-zinc-900">
          Authentication is temporarily unavailable.
        </strong>{" "}
        Please try again shortly.
      </div>
    );
  }

  return (
    <div className="card card-warn text-left text-sm">
      <strong className="font-bold text-zinc-900">Server auth incomplete.</strong>{" "}
      Sign-in may work in the browser, but{" "}
      <code className="rounded bg-black/10 px-1 font-mono text-xs">
        PRIVY_APP_SECRET
      </code>{" "}
      is not set on the server, so comments, votes, and domain registration will
      return 401 until you add it (same Privy app as{" "}
      <code className="rounded bg-black/10 px-1 font-mono text-xs">
        NEXT_PUBLIC_PRIVY_APP_ID
      </code>
      ).
    </div>
  );
}
