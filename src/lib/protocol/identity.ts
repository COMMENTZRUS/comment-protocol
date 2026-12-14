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

export function authorDisplayKey(authorWallet: string, userId?: string | null): string {
  return `${userId ?? ""}:${authorWallet}`;
}

export async function resolveAuthorDisplaysBatch(
  items: ReadonlyArray<{ authorWallet: string; userId?: string | null }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (items.length === 0) return out;

  const userIds = Array.from(
    new Set(items.map((i) => i.userId).filter((id): id is string => Boolean(id))),
  );
  const wallets = Array.from(
    new Set(items.map((i) => i.authorWallet).filter(Boolean)),
  );

  const [usersById, usersByWallet] = await Promise.all([
    userIds.length > 0
      ? prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, username: true },
        })
      : Promise.resolve([]),
    wallets.length > 0
      ? prisma.user.findMany({
          where: { walletAddress: { in: wallets } },
          select: { walletAddress: true, username: true },
        })
      : Promise.resolve([]),
  ]);

  const nameById = new Map<string, string>();
  for (const u of usersById) {
    if (u.username) nameById.set(u.id, u.username);
  }
  const nameByWallet = new Map<string, string>();
  for (const u of usersByWallet) {
    if (u.walletAddress && u.username) {
      nameByWallet.set(u.walletAddress, u.username);
    }
  }

  for (const item of items) {
    const key = authorDisplayKey(item.authorWallet, item.userId);
    const display =
      (item.userId ? nameById.get(item.userId) : undefined) ??
      nameByWallet.get(item.authorWallet) ??
      item.authorWallet.slice(0, 8);
    out.set(key, display);
  }
  return out;
}

export async function getUserByPrivyDid(privyDid: string) {
  return prisma.user.findUnique({ where: { privyDid } });
}
