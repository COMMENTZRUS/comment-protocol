import { createHash } from "node:crypto";

export function categoryTagFromTargetId(targetId: string): string | null {
  try {
    const url = new URL(targetId);
    const seg = url.pathname.split("/").filter(Boolean)[0];
    if (!seg) return null;
    const map: Record<string, string> = {
      ai: "AI",
      crypto: "Crypto",
      degen: "Degen",
      gaming: "Gaming",
      film: "Film",
      nft: "NFT",
      memecoins: "Memecoins",
      depin: "DePIN",
      desci: "DeSci",
      hub: "Hub",
    };
    return map[seg.toLowerCase()] ?? seg.charAt(0).toUpperCase() + seg.slice(1);
  } catch {
    return null;
  }
}

export function hexToBytes32(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "");
  if (clean.length !== 64) throw new Error("Expected 32-byte hex");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** UTF-8 padded app id — matches on-chain `register_app` seeds (see post-deploy-init). */
export function appIdToBytes32(appId: string): Uint8Array {
  const buf = Buffer.alloc(32);
  buf.write(appId, 0, "utf8");
  return new Uint8Array(buf);
}

export function cidToBytes32(cidHashHex: string): Uint8Array {
  return hexToBytes32(cidHashHex);
}
