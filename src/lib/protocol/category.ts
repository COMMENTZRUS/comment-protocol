const CATEGORY_SEGMENT_MAP = new Map<string, string>([
  ["ai", "AI"],
  ["crypto", "Crypto"],
  ["degen", "Degen"],
  ["gaming", "Gaming"],
  ["film", "Film"],
  ["nft", "NFT"],
  ["memecoins", "Memecoins"],
  ["depin", "DePIN"],
  ["desci", "DeSci"],
  ["hub", "Hub"],
]);

export const ALLOWED_CATEGORY_TAGS = new Set<string>(CATEGORY_SEGMENT_MAP.values());

export function isAllowedCategoryTag(tag: string | null | undefined): tag is string {
  return typeof tag === "string" && ALLOWED_CATEGORY_TAGS.has(tag);
}

export function categoryTagFromTargetId(targetId: string): string | null {
  try {
    const url = new URL(targetId);
    const seg = url.pathname.split("/").filter(Boolean)[0];
    if (!seg) return null;
    return CATEGORY_SEGMENT_MAP.get(seg.toLowerCase()) ?? null;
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
