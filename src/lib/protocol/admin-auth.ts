import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
} from "@/lib/auth-user";
import { isExtensionSessionBearer } from "@/lib/extension-session";

export function isProtocolAdmin(privyDid: string): boolean {
  const admins = (process.env.PROTOCOL_ADMIN_DIDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return admins.includes(privyDid);
}

/**
 * Requires a direct Privy JWT belonging to a configured `PROTOCOL_ADMIN_DIDS` user.
 * Explicitly rejects `ext_v1.` extension session tokens (returning `null`, which admin
 * routes map to HTTP 403 Forbidden) before evaluating `PROTOCOL_ADMIN_DIDS` (C-V4-03).
 */
export async function requireProtocolAdmin(authHeader: string | null) {
  if (isExtensionSessionBearer(authHeader)) {
    return null;
  }
  const authed = await getAuthedPrivyUser(authHeader);
  if (!authed || !isProtocolAdmin(authed.privyDid)) return null;
  return authed;
}

/**
 * Variant of `requireProtocolAdmin` returning an explicit HTTP 403 Response when
 * rejected (including a clear error message when an `ext_v1.` bearer is supplied).
 */
export async function requireProtocolAdminOrResponse(
  authHeader: string | null,
  headers?: HeadersInit,
) {
  if (isExtensionSessionBearer(authHeader)) {
    return { admin: null, response: extensionBearerRejectedResponse(headers) } as const;
  }
  const admin = await requireProtocolAdmin(authHeader);
  if (!admin) {
    return {
      admin: null,
      response: Response.json({ error: "Forbidden" }, { status: 403, headers }),
    } as const;
  }
  return { admin, response: null } as const;
}
