/**
 * Optional Farcaster cast fetch via Neynar API when NEYNAR_API_KEY is set.
 */
export async function fetchFarcasterCastText(castHash: string): Promise<string | null> {
  const key = process.env.NEYNAR_API_KEY?.trim();
  if (!key) return null;

  const res = await fetch(
    `https://api.neynar.com/v2/farcaster/cast?identifier=${encodeURIComponent(castHash)}&type=hash`,
    { headers: { accept: "application/json", api_key: key } },
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { cast?: { text?: string } };
  return data.cast?.text?.trim() ?? null;
}
