import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";

export async function linkWalletToUser(userId: string, walletAddress: string): Promise<boolean> {
  const wallet = walletAddress.trim();
  if (!wallet) return false;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, privyDid: true, walletAddress: true },
  });
  if (!user) return false;

  if (user.walletAddress) {
    return user.walletAddress === wallet;
  }

  const ownsWallet = await verifyPrivyUserOwnsSolanaWallet(user.privyDid, wallet);
  if (!ownsWallet) return false;

  const existing = await prisma.user.findUnique({
    where: { walletAddress: wallet },
    select: { id: true },
  });
  if (existing && existing.id !== userId) return false;

  try {
    const updated = await prisma.user.updateMany({
      where: { id: userId, walletAddress: null },
      data: { walletAddress: wallet },
    });
    return updated.count > 0;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return false;
    }
    throw err;
  }
}

export async function resolveAuthorDisplay(
  authorWallet: string,
  userId?: string | null,
): Promise<string> {
  if (userId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { username: true },
    });
    if (user?.username) return user.username;
  }
  const byWallet = await prisma.user.findFirst({
    where: { walletAddress: authorWallet },
    select: { username: true },
  });
  if (byWallet?.username) return byWallet.username;
  return authorWallet.slice(0, 8);
}

export async function getUserByPrivyDid(privyDid: string) {
  return prisma.user.findUnique({ where: { privyDid } });
}
