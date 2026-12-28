"use client";

import { useEffect } from "react";

const SAFE_EMBED_ID_RE = /^cp_[a-zA-Z0-9_-]{4,64}$/;

function parseSafeParentOrigin(rawOrigin: string): string | null {
  if (!rawOrigin || rawOrigin === "null") return null;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === "https:") return parsed.origin;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

export function EmbedHeightReporter({ embedId }: { embedId?: string }) {
  useEffect(() => {
    if (typeof window === "undefined" || window.parent === window) return;

    const queryEmbedId =
      new URLSearchParams(window.location.search).get("embedId")?.trim() || "";
    const initialId = embedId?.trim() || queryEmbedId;
    let activeEmbedId = SAFE_EMBED_ID_RE.test(initialId) ? initialId : "";
    let parentOrigin: string | null = null;
    let lastHeight = -1;

    const sendHeight = (force = false) => {
      if (!activeEmbedId) return;
      const h = Math.max(
        260,
        Math.min(
          4000,
          Math.ceil(
            Math.max(
              document.body?.scrollHeight ?? 0,
              document.documentElement?.scrollHeight ?? 0,
            ),
          ),
        ),
      );
      if (!force && h === lastHeight) return;
      lastHeight = h;
      window.parent.postMessage(
        {
          type: "commentprotocol:resize",
          embedId: activeEmbedId,
          height: h,
        },
        parentOrigin ?? "*",
      );
    };

    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as { type?: unknown; embedId?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.type !== "commentprotocol:init") return;
      if (
        typeof data.embedId !== "string" ||
        !SAFE_EMBED_ID_RE.test(data.embedId)
      ) {
        return;
      }
      activeEmbedId = data.embedId;
      const safeOrigin = parseSafeParentOrigin(event.origin);
      if (safeOrigin) {
        parentOrigin = safeOrigin;
      }
      lastHeight = -1;
      sendHeight(true);
    };

    window.addEventListener("message", onMessage);

    // Notify host embed.js that the iframe listener is ready (handles load-order races).
    window.parent.postMessage({ type: "commentprotocol:ready" }, "*");

    if (activeEmbedId) {
      sendHeight(true);
    }

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => sendHeight(false))
        : null;
    if (ro && document.body) {
      ro.observe(document.body);
    }
    const timer = window.setInterval(() => sendHeight(false), 1200);
    return () => {
      window.removeEventListener("message", onMessage);
      ro?.disconnect();
      window.clearInterval(timer);
    };
  }, [embedId]);

  return null;
}
