export const FARCASTER_CAST_HASH_RE = /^(0x)?[a-fA-F0-9]{40}$/;

/**
 * Optional Farcaster cast fetch via Neynar API when NEYNAR_API_KEY is set.
 */
export async function fetchFarcasterCastText(castHash: string): Promise<string | null> {
  const trimmed = castHash.trim();
  if (!FARCASTER_CAST_HASH_RE.test(trimmed)) return null;

  const key = process.env.NEYNAR_API_KEY?.trim();
  if (!key) return null;

  try {
    const res = await fetch(
      `https://api.neynar.com/v2/farcaster/cast?identifier=${encodeURIComponent(trimmed)}&type=hash`,
      {
        headers: { accept: "application/json", api_key: key },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { cast?: { text?: string } };
    return data.cast?.text?.trim() ?? null;
  } catch {
    return null;
  }
}
