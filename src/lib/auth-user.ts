import { prisma } from "@/lib/prisma";
import { verifyBearerAccessToken } from "@/lib/privy";

export async function getAuthedDbUser(authorization: string | null) {
  const verified = await verifyBearerAccessToken(authorization);
  if (!verified) return null;
  return prisma.user.upsert({
    where: { privyDid: verified.userId },
    create: { privyDid: verified.userId },
    update: {},
  });
}
