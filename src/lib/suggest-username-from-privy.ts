import type { User } from "@privy-io/react-auth";
import { isValidUsername, normalizeUsername } from "@/lib/username";

function sanitizeBase(raw: string): string {
  let s = raw.trim().toLowerCase();
  const at = s.indexOf("@");
  if (at > 0) s = s.slice(0, at);
  s = s.replace(/\+[^@]*/, "");
  s = s.replace(/[^a-z0-9_-]+/g, "_");
  s = s.replace(/_+/g, "_").replace(/^_|_$/g, "");
  return s;
}

function fitLength(base: string): string {
  if (base.length <= 20) return base;
  return base.slice(0, 20).replace(/_+$/g, "") || base.slice(0, 20);
}

function ensureValid(base: string): string | null {
  const n = normalizeUsername(fitLength(base));
  if (n.length >= 3 && n.length <= 20 && isValidUsername(n)) return n;
  return null;
}

/**
 * Derives a handle suggestion from Privy profile (email, OAuth, wallet, etc.).
 * User can edit before saving; may still collide on PATCH — UI handles 409.
 */
export function suggestUsernameFromPrivyUser(
  user: User | null | undefined
): string {
  if (!user) return "";

  const candidates: string[] = [];

  const push = (s: string | null | undefined) => {
    if (s) candidates.push(sanitizeBase(s));
  };

  push(user.github?.username ?? undefined);
  push(user.twitter?.username?.replace(/^@/, "") ?? undefined);
  push(user.farcaster?.username ?? undefined);
  push(user.discord?.username ?? undefined);
  push(user.instagram?.username ?? undefined);
  push(user.telegram?.username ?? undefined);
  if (user.telegram?.firstName)
    push(user.telegram.firstName.replace(/\s+/g, "_"));

  if (user.google?.email) push(user.google.email);
  if (user.google?.name) push(user.google.name.replace(/\s+/g, "_"));

  if (user.email?.address) push(user.email.address);

  if (user.spotify?.email) push(user.spotify.email);

  for (const c of candidates) {
    const v = ensureValid(c);
    if (v) return v;
  }

  const addr = user.wallet?.address;
  if (addr && addr.length >= 10) {
    const hex = addr.replace(/^0x/i, "").slice(-8);
    const w = ensureValid(`w_${hex}`);
    if (w) return w;
  }

  const tail = user.id.replace(/[^a-z0-9]/gi, "").slice(-12) || "user";
  let fallback = sanitizeBase(tail) || "user";
  if (fallback.length < 3) {
    fallback = `${fallback}_${Math.floor(100 + Math.random() * 899)}`;
  }
  const v = ensureValid(fallback);
  if (v) return v;

  return `user_${Math.floor(10000 + Math.random() * 89999)}`;
}
