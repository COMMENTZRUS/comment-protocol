import { getAuthedDbUser } from "@/lib/auth-user";

export function isProtocolAdmin(privyDid: string): boolean {
  const admins = (process.env.PROTOCOL_ADMIN_DIDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return admins.includes(privyDid);
}

export async function requireProtocolAdmin(authHeader: string | null) {
  const authed = await getAuthedDbUser(authHeader);
  if (!authed || !isProtocolAdmin(authed.privyDid)) return null;
  return authed;
}
