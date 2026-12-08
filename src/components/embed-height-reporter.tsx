"use client";

import { useEffect } from "react";

export function EmbedHeightReporter({ embedId }: { embedId?: string }) {
  useEffect(() => {
    if (typeof window === "undefined" || window.parent === window) return;

    const sendHeight = () => {
      const h = Math.max(
        260,
        Math.min(
          4000,
          Math.ceil(
            Math.max(
              document.body?.scrollHeight ?? 0,
              document.documentElement?.scrollHeight ?? 0
            )
          )
        )
      );
      window.parent.postMessage(
        {
          type: "commentprotocol:resize",
          embedId: embedId || "",
          height: h,
        },
        "*"
      );
    };

    sendHeight();
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => sendHeight())
        : null;
    if (ro && document.body) {
      ro.observe(document.body);
    }
    const timer = window.setInterval(sendHeight, 1200);
    return () => {
      ro?.disconnect();
      window.clearInterval(timer);
    };
  }, [embedId]);

  return null;
}
