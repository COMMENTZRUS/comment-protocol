import { stripWww } from "@/lib/hostname";

/**
 * Canonical mapping of all 27 TopNews boards (Main + Denizen + Degen hubs),
 * strictly scoped by hub prefix and verified TopNews hostnames (`topnews.network`, `toptop.network`).
 */
const MAIN_BOARD_MAP = new Map<string, string>([
  ["ai", "AI"],
  ["crypto", "Crypto"],
  ["memecoins", "Memecoins"],
  ["podcasts", "Podcasts"],
  ["nft", "NFT"],
  ["desci", "DeSci"],
  ["film", "Film"],
  ["gaming", "Gaming"],
  ["awesome-news", "awesome-news"],
  ["a-rich-mans-news", "a-rich-mans-news"],
  ["brutal-news", "brutal-news"],
  // Legacy aliases routed to canonical boards
  ["depin", "Podcasts"],
  ["ai-hollywood", "travel-destinations"],
  ["longevity", "health-and-fitness"],
]);

const DENIZEN_BOARD_MAP = new Map<string, string>([
  ["good-books", "good-books"],
  ["open-source-ai", "open-source-ai"],
  ["cool-hardware", "cool-hardware"],
  ["nature", "nature"],
  ["health-and-fitness", "health-and-fitness"],
  ["ai-agriculture", "ai-agriculture"],
  ["online-courses", "online-courses"],
  ["travel-destinations", "travel-destinations"],
  // Legacy aliases inside Denizen hub
  ["ai-hollywood", "travel-destinations"],
  ["longevity", "health-and-fitness"],
  ["lo-fi-music", "health-and-fitness"],
]);

const DEGEN_BOARD_MAP = new Map<string, string>([
  ["dark-ai", "dark-ai"],
  ["robotics", "robotics"],
  ["cyberhacks", "cyberhacks"],
  ["psychedelia", "psychedelia"],
  ["gangsta-rap", "gangsta-rap"],
  ["politics", "politics"],
  ["sportsbetting", "sportsbetting"],
  ["degen", "degen"],
  // Legacy aliases inside Degen hub
  ["psychedelics", "psychedelia"],
  // Legacy `/degen/item/<id>` and `/degen/headline/<id>` paths belong to the `degen` board
  ["item", "degen"],
  ["headline", "degen"],
]);

const BOARD_SLUG_ALIASES = new Map<string, string>([
  ["depin", "podcasts"],
  ["ai-hollywood", "travel-destinations"],
  ["longevity", "health-and-fitness"],
  ["lo-fi-music", "health-and-fitness"],
  ["psychedelics", "psychedelia"],
]);

const CANONICAL_CATEGORY_BY_SLUG = new Map<string, string>([
  ["ai", "AI"],
  ["crypto", "Crypto"],
  ["memecoins", "Memecoins"],
  ["podcasts", "Podcasts"],
  ["nft", "NFT"],
  ["desci", "DeSci"],
  ["film", "Film"],
  ["gaming", "Gaming"],
  ["awesome-news", "awesome-news"],
  ["a-rich-mans-news", "a-rich-mans-news"],
  ["brutal-news", "brutal-news"],
  ["good-books", "good-books"],
  ["open-source-ai", "open-source-ai"],
  ["cool-hardware", "cool-hardware"],
  ["nature", "nature"],
  ["health-and-fitness", "health-and-fitness"],
  ["ai-agriculture", "ai-agriculture"],
  ["online-courses", "online-courses"],
  ["travel-destinations", "travel-destinations"],
  ["dark-ai", "dark-ai"],
  ["robotics", "robotics"],
  ["cyberhacks", "cyberhacks"],
  ["psychedelia", "psychedelia"],
  ["gangsta-rap", "gangsta-rap"],
  ["politics", "politics"],
  ["sportsbetting", "sportsbetting"],
  ["degen", "degen"],
]);

const BOARD_PATH_PREFIX_MAP = new Map<string, string>([
  ["crypto", "/crypto"],
  ["ai", "/ai"],
  ["memecoins", "/memecoins"],
  ["podcasts", "/podcasts"],
  ["nft", "/nft"],
  ["desci", "/desci"],
  ["film", "/film"],
  ["gaming", "/gaming"],
  ["awesome-news", "/awesome-news"],
  ["a-rich-mans-news", "/a-rich-mans-news"],
  ["brutal-news", "/brutal-news"],
  ["good-books", "/denizen/good-books"],
  ["open-source-ai", "/denizen/open-source-ai"],
  ["cool-hardware", "/denizen/cool-hardware"],
  ["nature", "/denizen/nature"],
  ["health-and-fitness", "/denizen/health-and-fitness"],
  ["ai-agriculture", "/denizen/ai-agriculture"],
  ["online-courses", "/denizen/online-courses"],
  ["travel-destinations", "/denizen/travel-destinations"],
  ["dark-ai", "/degen/dark-ai"],
  ["robotics", "/degen/robotics"],
  ["cyberhacks", "/degen/cyberhacks"],
  ["psychedelia", "/degen/psychedelia"],
  ["gangsta-rap", "/degen/gangsta-rap"],
  ["politics", "/degen/politics"],
  ["sportsbetting", "/degen/sportsbetting"],
  ["degen", "/degen/degen"],
]);

export const TOPNEWS_ALLOWED_APEX_HOSTS = new Set<string>([
  "topnews.network",
  "toptop.network",
]);

export const PRIVATE_TOPNEWS_BOARDS = new Set<string>(["a-rich-mans-news"]);

export const PUBLIC_TOPNEWS_BOARD_SLUGS: readonly string[] = Array.from(
  CANONICAL_CATEGORY_BY_SLUG.keys(),
).filter((slug) => !PRIVATE_TOPNEWS_BOARDS.has(slug));

export const ALLOWED_CATEGORY_TAGS = new Set<string>(CANONICAL_CATEGORY_BY_SLUG.values());

export function isTopNewsHost(hostname: string): boolean {
  return TOPNEWS_ALLOWED_APEX_HOSTS.has(stripWww(hostname.trim().toLowerCase()));
}

export function isAllowedCategoryTag(tag: string | null | undefined): tag is string {
  return typeof tag === "string" && ALLOWED_CATEGORY_TAGS.has(tag);
}

/**
 * Normalizes any board slug or legacy category tag (e.g. `"Degen"`, `"DePIN"`, `"crypto"`)
 * into its canonical `categoryTag` string, or `null` if unknown.
 */
export function canonicalizeCategoryTag(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const info = resolveTopNewsBoardInfo(raw);
  return info ? info.categoryTag : null;
}

/**
 * Resolves a TopNews board slug (e.g. `"crypto"`, `"dark-ai"`, `"Crypto"`, or legacy `"depin"`)
 * strictly to one of the 27 canonical boards (`slug`, `categoryTag`, `pathPrefix`, plus any
 * legacy path prefixes that still map to that board).
 */
export function resolveTopNewsBoardInfo(rawBoard: string): {
  slug: string;
  categoryTag: string;
  pathPrefix: string;
  legacyPathPrefixes?: string[];
} | null {
  const input = rawBoard.trim().toLowerCase();
  if (!input) return null;
  const slug = BOARD_SLUG_ALIASES.get(input) ?? input;
  const categoryTag = CANONICAL_CATEGORY_BY_SLUG.get(slug);
  const pathPrefix = BOARD_PATH_PREFIX_MAP.get(slug);
  if (!categoryTag || !pathPrefix) return null;

  let legacyPathPrefixes: string[] | undefined;
  if (slug === "degen") legacyPathPrefixes = ["/degen/item", "/degen/headline"];
  else if (slug === "podcasts") legacyPathPrefixes = ["/depin"];
  else if (slug === "travel-destinations") legacyPathPrefixes = ["/ai-hollywood", "/denizen/ai-hollywood"];
  else if (slug === "health-and-fitness")
    legacyPathPrefixes = ["/longevity", "/denizen/longevity", "/denizen/lo-fi-music"];
  else if (slug === "psychedelia") legacyPathPrefixes = ["/degen/psychedelics"];

  return {
    slug,
    categoryTag,
    pathPrefix,
    ...(legacyPathPrefixes ? { legacyPathPrefixes } : {}),
  };
}

function decodePathSegmentSafely(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function decodeSegmentUpToTwice(raw: string): string | null {
  const once = decodePathSegmentSafely(raw);
  if (once === null) return null;
  const twice = decodePathSegmentSafely(once);
  return (twice ?? once).trim().toLowerCase();
}

/**
 * Returns true when `targetId` points to a private TopNews board (`PRIVATE_TOPNEWS_BOARDS`)
 * regardless of port, case, or single/double percent-encoding (H-V4-14).
 */
export function isPrivateTopNewsBoardTarget(targetId: string): boolean {
  try {
    const url = new URL(targetId);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (!isTopNewsHost(url.hostname)) return false;
    const rawParts = url.pathname.split("/").filter(Boolean);
    for (const part of rawParts) {
      const decoded = decodeSegmentUpToTwice(part);
      if (decoded === null) continue;
      if (PRIVATE_TOPNEWS_BOARDS.has(decoded)) return true;
      const info = resolveTopNewsBoardInfo(decoded);
      if (info && PRIVATE_TOPNEWS_BOARDS.has(info.slug)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Extracts a canonical TopNews `categoryTag` ONLY from `http:`/`https:` URLs hosted on
 * `topnews.network` or `toptop.network` (with optional `www.`, default ports only — except
 * private boards which are always detected regardless of port or percent-encoding, H-V4-14)
 * and strictly matching hub-scoped board paths (no cross-hub mixing like `/degen/crypto/`).
 */
export function categoryTagFromTargetId(targetId: string): string | null {
  try {
    const url = new URL(targetId);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!isTopNewsHost(url.hostname)) return null;
    const rawParts = url.pathname.split("/").filter(Boolean);
    if (rawParts.length === 0) return null;

    // Decode percent-encoded path segments safely (reject malformed `%` sequences, H-V4-14).
    const parts: string[] = [];
    for (const rawSeg of rawParts) {
      const decoded = decodePathSegmentSafely(rawSeg);
      if (decoded === null) return null;
      // Reject path separators hidden inside percent-encoding (e.g. `%2f`).
      if (decoded.includes("/") || decoded.includes("\\")) return null;
      parts.push(decoded);
    }

    const first = parts[0].toLowerCase();
    let resolved: string | null;
    if (first === "denizen") {
      if (!parts[1]) return null;
      resolved = DENIZEN_BOARD_MAP.get(parts[1].toLowerCase()) ?? null;
    } else if (first === "degen") {
      if (!parts[1]) return null;
      resolved = DEGEN_BOARD_MAP.get(parts[1].toLowerCase()) ?? null;
    } else {
      resolved = MAIN_BOARD_MAP.get(first) ?? null;
    }

    // Always detect private boards even on non-default ports or double-encoded paths (H-V4-14).
    if (resolved && PRIVATE_TOPNEWS_BOARDS.has(resolved.toLowerCase())) {
      return resolved;
    }
    if (isPrivateTopNewsBoardTarget(targetId)) {
      return "a-rich-mans-news";
    }
    if (url.port !== "") return null;
    return resolved;
  } catch {
    return null;
  }
}

/**
 * Validates that a TopNews URL target is a strictly canonical `/item/<id>` or `/headline/<id>` URL
 * on `topnews.network` / `toptop.network` with no non-default port, query string, or extra segments.
 */
export function parseTopNewsTargetUrl(targetId: string): {
  boardSlug: string;
  categoryTag: string;
  kind: "item" | "headline";
  itemId: string;
} | null {
  try {
    const url = new URL(targetId);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.port !== "" || url.search !== "" || url.hash !== "") return null;
    if (url.username !== "" || url.password !== "") return null;
    if (!isTopNewsHost(url.hostname)) return null;
    const categoryTag = categoryTagFromTargetId(targetId);
    if (!categoryTag) return null;
    const boardInfo = resolveTopNewsBoardInfo(categoryTag);
    if (!boardInfo) return null;

    const rawParts = url.pathname.split("/").filter(Boolean);
    const parts: string[] = [];
    for (const rawSeg of rawParts) {
      const decoded = decodePathSegmentSafely(rawSeg);
      if (decoded === null || decoded.includes("/") || decoded.includes("\\")) return null;
      parts.push(decoded);
    }
    if (parts.length < 3 || parts.length > 4) return null;
    const first = parts[0].toLowerCase();
    let expectedKindIdx: number;
    if (first === "denizen") {
      expectedKindIdx = 2;
    } else if (first === "degen") {
      const second = parts[1]?.toLowerCase();
      expectedKindIdx = second === "item" || second === "headline" ? 1 : 2;
    } else {
      expectedKindIdx = 1;
    }
    if (parts.length !== expectedKindIdx + 2) return null;
    const kindRaw = parts[expectedKindIdx].toLowerCase();
    if (kindRaw !== "item" && kindRaw !== "headline") return null;
    const itemId = parts[expectedKindIdx + 1];
    if (!itemId || itemId === "." || itemId === "..") return null;
    const kind = kindRaw as "item" | "headline";
    return {
      boardSlug: boardInfo.slug,
      categoryTag: boardInfo.categoryTag,
      kind,
      itemId,
    };
  } catch {
    return null;
  }
}

export function isTopNewsHeadlineTarget(
  targetId: string | null | undefined,
  client?: string | null,
): boolean {
  if (typeof client === "string" && client.trim().toLowerCase() === "topnews-headline") {
    return true;
  }
  // H-V4-14: Scope `/headline/` detection strictly to TopNews hosts so third-party URLs
  // containing `/headline/` (e.g. news sites) are never falsely rejected.
  if (typeof targetId === "string") {
    try {
      const parsed = new URL(targetId);
      if (!isTopNewsHost(parsed.hostname)) return false;
      const segments = parsed.pathname.split("/").filter(Boolean);
      return segments.some((seg) => {
        const decoded = decodePathSegmentSafely(seg);
        return (decoded ?? seg).toLowerCase() === "headline";
      });
    } catch {
      return false;
    }
  }
  return false;
}

export const EXCLUDE_HEADLINE_MIRROR_WHERE = {
  NOT: [
    { client: { equals: "topnews-headline", mode: "insensitive" as const } },
    {
      AND: [
        {
          OR: [
            { appId: "topnews" },
            { targetDomain: { in: ["topnews.network", "toptop.network"] } },
            { targetId: { contains: "topnews.network/", mode: "insensitive" as const } },
            { targetId: { contains: "toptop.network/", mode: "insensitive" as const } },
          ],
        },
        { targetId: { contains: "/headline/", mode: "insensitive" as const } },
      ],
    },
  ],
};

export function hexToBytes32(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "");
  if (clean.length !== 64 || !/^[a-fA-F0-9]{64}$/.test(clean)) {
    throw new Error("Expected 32-byte hex");
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** UTF-8 padded app id — matches on-chain `register_app` seeds (see post-deploy-init). */
export function appIdToBytes32(appId: string): Uint8Array {
  const byteLen = Buffer.byteLength(appId, "utf8");
  if (byteLen > 32) {
    throw new Error(`appId exceeds 32 UTF-8 bytes (${byteLen} bytes)`);
  }
  const buf = Buffer.alloc(32);
  buf.write(appId, 0, "utf8");
  return new Uint8Array(buf);
}

export function cidToBytes32(cidHashHex: string): Uint8Array {
  return hexToBytes32(cidHashHex);
}
