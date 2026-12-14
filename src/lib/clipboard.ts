"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function useCopyFeedback(resetMs = 1800): {
  copiedKey: string | null;
  copyText: (key: string, text: string) => Promise<boolean>;
} {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const copyText = useCallback(
    async (key: string, text: string): Promise<boolean> => {
      const ok = await copyToClipboard(text);
      if (!ok) return false;

      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      setCopiedKey(key);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, resetMs);
      return true;
    },
    [resetMs]
  );

  return { copiedKey, copyText };
}
