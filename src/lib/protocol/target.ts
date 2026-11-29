import { createHash } from "node:crypto";
import type { CommentTarget, CommentTargetType } from "./constants";

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
]);

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeUrlTarget(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return raw.trim().toLowerCase();
  }
  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase();
  if ((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80")) {
    url.port = "";
  }
  url.hash = "";
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  }
  const params = [...url.searchParams.entries()]
    .filter(([key]) => !TRACKING_PARAMS.has(key.toLowerCase()))
    .sort(([ak, av], [bk, bv]) => {
      const cmp = compareCodePoints(ak, bk);
      return cmp !== 0 ? cmp : compareCodePoints(av, bv);
    });
  url.search = "";
  for (const [key, value] of params) {
    url.searchParams.append(key, value);
  }
  return url.toString();
}

export function normalizeTargetId(type: CommentTargetType, id: string): string {
  const trimmed = id.trim();
  if (type === "url") return normalizeUrlTarget(trimmed);
  if (type === "domain") return trimmed.toLowerCase().replace(/^www\./, "");
  if (type === "solana_account" || type === "token_mint" || type === "nft_mint") {
    return trimmed;
  }
  if (type === "transaction") {
    return /^0x/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
  }
  return trimmed;
}

export function targetHash(type: CommentTargetType, id: string): string {
  const normalized = normalizeTargetId(type, id);
  return sha256Hex(`${type}:${normalized}`);
}

export function targetFromHashInput(type: CommentTargetType, id: string): CommentTarget {
  return { type, id: normalizeTargetId(type, id) };
}
