export const CONTENT_KINDS = ["video", "domain", "market", "tx", "place", "star"] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];

export const THREAD_SCOPES = ["domain", "video", "market", "tx", "place", "star"] as const;
export type ThreadScope = (typeof THREAD_SCOPES)[number];

export type ThreadRef = {
  scope: ThreadScope;
  key: string;
};

export function normalizeCorrelationId(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  return value.slice(0, 128);
}

export function isThreadRef(value: unknown): value is ThreadRef {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { scope?: unknown; key?: unknown };
  return (
    typeof candidate.scope === "string" &&
    THREAD_SCOPES.includes(candidate.scope as ThreadScope) &&
    typeof candidate.key === "string" &&
    candidate.key.trim().length > 0
  );
}
