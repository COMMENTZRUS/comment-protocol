import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { verifyBearerAccessToken } from "@/lib/privy";
import {
  isExtensionSessionBearer,
  verifyExtensionSessionBearer,
} from "@/lib/extension-session";
import {
  ensureHumanityTierForAuthedUser,
  HUMANITY_TIER_PRIVY_AUTH,
} from "@/lib/protocol/reputation";

export const EXTENSION_BEARER_REJECTED_ERROR =
  "Extension session tokens cannot perform this action — sign in with Privy.";

function isUniqueConstraintError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code === "P2002";
  }
  return Boolean(
    err && typeof err === "object" && (err as { code?: unknown }).code === "P2002"
  );
}

/**
 * Returns true when the Authorization header presents an `ext_v1.` extension session token,
 * which MUST be rejected with HTTP 403 on financial, account, PoH, sponsor, and admin routes.
 */
export function isExtensionBearerRejected(authorization: string | null): boolean {
  return isExtensionSessionBearer(authorization);
}

export function extensionBearerRejectedResponse(headers?: HeadersInit): Response {
  return Response.json(
    { error: EXTENSION_BEARER_REJECTED_ERROR },
    { status: 403, headers }
  );
}

async function findOrCreatePrivyUser(privyDid: string) {
  let user = await prisma.user.findUnique({
    where: { privyDid },
  });
  if (!user) {
    try {
      user = await prisma.user.create({
        data: {
          privyDid,
          humanityTier: HUMANITY_TIER_PRIVY_AUTH,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        user = await prisma.user.findUnique({
          where: { privyDid },
        });
        if (!user) throw err;
      } else {
        throw err;
      }
    }
  }
  if ((user.humanityTier ?? 0) < HUMANITY_TIER_PRIVY_AUTH) {
    await ensureHumanityTierForAuthedUser(user.id);
  }
  return user;
}

/**
 * Authenticates ONLY a direct Privy Bearer JWT (explicitly rejecting `ext_v1.` extension
 * session tokens by returning `null`). Use on withdrawals, claims, account mutations,
 * PoH verification, domain sponsor management, and admin endpoints (C-V4-03).
 */
export async function getAuthedPrivyUser(authorization: string | null) {
  if (isExtensionSessionBearer(authorization)) {
    return null;
  }
  const verified = await verifyBearerAccessToken(authorization);
  if (!verified) return null;
  return findOrCreatePrivyUser(verified.userId);
}

export async function getAuthedDbUserWithMeta(authorization: string | null) {
  if (isExtensionSessionBearer(authorization)) {
    const extSession = verifyExtensionSessionBearer(authorization);
    if (!extSession) return null;
    const user = await prisma.user.findUnique({
      where: { id: extSession.uid },
    });
    if (!user || user.privyDid !== extSession.did) return null;
    if ((extSession.ver ?? 0) !== (user.extSessionVersion ?? 0)) {
      return null;
    }
    if ((user.humanityTier ?? 0) < HUMANITY_TIER_PRIVY_AUTH) {
      await ensureHumanityTierForAuthedUser(user.id);
    }
    return { user, verifiedExtPubkey: extSession.epk };
  }

  const verified = await verifyBearerAccessToken(authorization);
  if (!verified) return null;
  const user = await findOrCreatePrivyUser(verified.userId);
  return { user, verifiedExtPubkey: null as string | null };
}

export async function getAuthedDbUser(authorization: string | null) {
  const res = await getAuthedDbUserWithMeta(authorization);
  return res?.user ?? null;
}
