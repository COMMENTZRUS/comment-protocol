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

export function appIdToBytes32(appId: string): Uint8Array {
  return hexToBytes32(createHash("sha256").update(appId, "utf8").digest("hex"));
}

export function cidToBytes32(cidHashHex: string): Uint8Array {
  return hexToBytes32(cidHashHex);
}
