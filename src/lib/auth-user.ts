import { prisma } from "@/lib/prisma";
import { verifyBearerAccessToken } from "@/lib/privy";
import {
  ensureHumanityTierForAuthedUser,
  HUMANITY_TIER_PRIVY_AUTH,
} from "@/lib/protocol/reputation";

export async function getAuthedDbUser(authorization: string | null) {
  const verified = await verifyBearerAccessToken(authorization);
  if (!verified) return null;
  const user = await prisma.user.upsert({
    where: { privyDid: verified.userId },
    create: { privyDid: verified.userId, humanityTier: HUMANITY_TIER_PRIVY_AUTH },
    update: {},
  });
  await ensureHumanityTierForAuthedUser(user.id);
  return user;
}
