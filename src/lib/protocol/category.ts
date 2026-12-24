/**
 * Canonical mapping of all 27 TopNews boards (legacy + Denizen + Degen hubs).
 * Keys are lowercase URL path segments or board slugs; values are canonical categoryTag strings.
 */
const CATEGORY_SEGMENT_MAP = new Map<string, string>([
  // Main hub (8 + 3 emoji boards)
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
  // Denizen hub (8 boards)
  ["good-books", "good-books"],
  ["open-source-ai", "open-source-ai"],
  ["cool-hardware", "cool-hardware"],
  ["nature", "nature"],
  ["health-and-fitness", "health-and-fitness"],
  ["ai-agriculture", "ai-agriculture"],
  ["online-courses", "online-courses"],
  ["travel-destinations", "travel-destinations"],
  // Degen hub (8 boards)
  ["dark-ai", "dark-ai"],
  ["robotics", "robotics"],
  ["cyberhacks", "cyberhacks"],
  ["psychedelia", "psychedelia"],
  ["gangsta-rap", "gangsta-rap"],
  ["politics", "politics"],
  ["sportsbetting", "sportsbetting"],
  ["degen", "degen"],
  // Legacy aliases
  ["depin", "DePIN"],
  ["hub", "Hub"],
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

export const ALLOWED_CATEGORY_TAGS = new Set<string>(CATEGORY_SEGMENT_MAP.values());

export function isAllowedCategoryTag(tag: string | null | undefined): tag is string {
  return typeof tag === "string" && ALLOWED_CATEGORY_TAGS.has(tag);
}

/**
 * Resolves a TopNews board slug (e.g. `"crypto"`, `"dark-ai"`, `"Crypto"`) to its
 * canonical `categoryTag` and URL `pathPrefix` (e.g. `"/degen/dark-ai"`).
 */
export function resolveTopNewsBoardInfo(rawBoard: string): {
  slug: string;
  categoryTag: string;
  pathPrefix: string;
} | null {
  const slug = rawBoard.trim().toLowerCase();
  if (!slug) return null;
  const categoryTag = CATEGORY_SEGMENT_MAP.get(slug);
  const pathPrefix = BOARD_PATH_PREFIX_MAP.get(slug);
  if (!categoryTag && !pathPrefix) return null;
  return {
    slug,
    categoryTag: categoryTag ?? slug,
    pathPrefix: pathPrefix ?? `/${slug}`,
  };
}

export function categoryTagFromTargetId(targetId: string): string | null {
  try {
    const url = new URL(targetId);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length === 0) return null;
    const first = parts[0].toLowerCase();
    // Nested hub paths: /denizen/<board>/item/... or /degen/<board>/headline/...
    if ((first === "denizen" || first === "degen") && parts[1]) {
      const nested = CATEGORY_SEGMENT_MAP.get(parts[1].toLowerCase());
      if (nested) return nested;
    }
    return CATEGORY_SEGMENT_MAP.get(first) ?? null;
  } catch {
    return null;
  }
}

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
