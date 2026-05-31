import { prisma } from "@/lib/prisma";

export async function linkWalletToUser(userId: string, walletAddress: string): Promise<void> {
  const wallet = walletAddress.trim();
  if (!wallet) return;

  const existing = await prisma.user.findUnique({ where: { walletAddress: wallet } });
  if (existing && existing.id !== userId) return;

  await prisma.user.update({
    where: { id: userId },
    data: { walletAddress: wallet },
  });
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
