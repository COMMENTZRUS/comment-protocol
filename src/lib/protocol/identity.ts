import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";

const FORCE_INCLUDE_PLACEHOLDER_PREFIX = "did:solana:force:";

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

  const expectedPlaceholderDid = `${FORCE_INCLUDE_PLACEHOLDER_PREFIX}${wallet}`;

  try {
    return await prisma.$transaction(async (tx) => {
      const freshUser = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, walletAddress: true },
      });
      if (!freshUser) return false;
      if (freshUser.walletAddress) {
        return freshUser.walletAddress === wallet;
      }

      const existing = await tx.user.findUnique({
        where: { walletAddress: wallet },
        select: {
          id: true,
          privyDid: true,
          karma: true,
          protocolReputationScore: true,
          agentReputationScore: true,
          commentEarningsMicroUsdc: true,
          reputationMicroUsdc: true,
          tipJarMicroUsdc: true,
        },
      });

      if (existing && existing.id !== userId) {
        if (existing.privyDid !== expectedPlaceholderDid) {
          return false;
        }

        const placeholderId = existing.id;

        // 1. Migrate comments authored via force-include
        await tx.protocolComment.updateMany({
          where: { userId: placeholderId },
          data: { userId },
        });

        // 2. Migrate protocol votes while avoiding (userId, commentId) unique collisions
        //    AND deleting + reversing score for any migrated self-votes (H-V4-16).
        const placeholderVotes = await tx.protocolCommentVote.findMany({
          where: { userId: placeholderId },
          select: {
            id: true,
            commentId: true,
            voteType: true,
            value: true,
            comment: { select: { userId: true } },
          },
        });
        if (placeholderVotes.length > 0) {
          const existingRealVotes = await tx.protocolCommentVote.findMany({
            where: {
              userId,
              commentId: { in: placeholderVotes.map((v) => v.commentId) },
            },
            select: { commentId: true },
          });
          const realCommentIds = new Set(existingRealVotes.map((v) => v.commentId));
          for (const pv of placeholderVotes) {
            const isSelfVoteAfterMerge = pv.comment?.userId === userId;
            if (!realCommentIds.has(pv.commentId) && !isSelfVoteAfterMerge) {
              await tx.protocolCommentVote.update({
                where: { id: pv.id },
                data: { userId },
              });
            } else {
              // Remove colliding or self-vote placeholder row and reverse its score contribution
              const prevVal = pv.voteType === "retract" ? 0 : pv.value;
              if (prevVal !== 0) {
                await tx.protocolComment.update({
                  where: { id: pv.commentId },
                  data: {
                    score: { increment: -prevVal },
                    upvotes: { increment: prevVal === 1 ? -1 : 0 },
                    downvotes: { increment: prevVal === -1 ? -1 : 0 },
                  },
                });
              }
              await tx.protocolCommentVote.delete({ where: { id: pv.id } });
            }
          }
        }

        // 3. Migrate prize pool earnings while handling (distributionId, userId) unique collisions
        //    and reconciling status, collectedMicroUsdc, and settledOnSolanaSplitter (H-V4-16).
        const placeholderEarnings = await tx.prizePoolEarning.findMany({
          where: { userId: placeholderId },
          select: {
            id: true,
            distributionId: true,
            amountMicroUsdc: true,
            scoreWeight: true,
            status: true,
            collectedMicroUsdc: true,
            settledOnSolanaSplitter: true,
          },
        });
        for (const pe of placeholderEarnings) {
          const realEarning = await tx.prizePoolEarning.findUnique({
            where: {
              distributionId_userId: {
                distributionId: pe.distributionId,
                userId,
              },
            },
            select: {
              id: true,
              amountMicroUsdc: true,
              scoreWeight: true,
              status: true,
              collectedMicroUsdc: true,
              settledOnSolanaSplitter: true,
            },
          });
          if (!realEarning) {
            await tx.prizePoolEarning.update({
              where: { id: pe.id },
              data: { userId },
            });
          } else {
            const peUncollected =
              pe.status === "claimed"
                ? BigInt(0)
                : pe.amountMicroUsdc > pe.collectedMicroUsdc
                  ? pe.amountMicroUsdc - pe.collectedMicroUsdc
                  : BigInt(0);

            if (pe.status === "claimed" || peUncollected <= BigInt(0)) {
              // Skip already-claimed placeholder earnings so claimed funds are never double-credited.
              await tx.prizePoolEarning.delete({ where: { id: pe.id } });
              continue;
            }

            // Preserve already-collected accounting when reopening a previously claimed real row
            // so only the placeholder's uncollected balance becomes claimable.
            const realCollectedBaseline =
              realEarning.status === "claimed"
                ? realEarning.collectedMicroUsdc > realEarning.amountMicroUsdc
                  ? realEarning.collectedMicroUsdc
                  : realEarning.amountMicroUsdc
                : realEarning.collectedMicroUsdc;
            const mergedAmount = realEarning.amountMicroUsdc + pe.amountMicroUsdc;
            const mergedCollected = realCollectedBaseline + pe.collectedMicroUsdc;
            const reopenedFromClaimed = realEarning.status === "claimed";
            const mergedStatus = reopenedFromClaimed ? "accrued" : realEarning.status;
            const mergedSettled =
              realEarning.settledOnSolanaSplitter && pe.settledOnSolanaSplitter;

            await tx.prizePoolEarning.update({
              where: { id: realEarning.id },
              data: {
                amountMicroUsdc: mergedAmount,
                scoreWeight: { increment: pe.scoreWeight },
                collectedMicroUsdc: mergedCollected,
                settledOnSolanaSplitter: mergedSettled,
                status: mergedStatus,
                ...(reopenedFromClaimed ? { claimedAt: null } : {}),
              },
            });
            await tx.prizePoolEarning.delete({ where: { id: pe.id } });
          }
        }

        // 4. Migrate protocol reports without colliding on (userId, commentId)
        const placeholderReports = await tx.protocolReport.findMany({
          where: { userId: placeholderId },
          select: { id: true, commentId: true },
        });
        if (placeholderReports.length > 0) {
          const existingReports = await tx.protocolReport.findMany({
            where: {
              userId,
              commentId: { in: placeholderReports.map((r) => r.commentId) },
            },
            select: { commentId: true },
          });
          const realReportCommentIds = new Set(existingReports.map((r) => r.commentId));
          for (const pr of placeholderReports) {
            if (!realReportCommentIds.has(pr.commentId)) {
              await tx.protocolReport.update({
                where: { id: pr.id },
                data: { userId },
              });
            } else {
              await tx.protocolReport.delete({ where: { id: pr.id } });
            }
          }
        }

        // 5. Migrate remaining FK relations (including Restrict FKs on wallet ledger & withdrawals)
        await Promise.all([
          tx.protocolCommentTip.updateMany({
            where: { fromUserId: placeholderId },
            data: { fromUserId: userId },
          }),
          tx.prizePoolDonation.updateMany({
            where: { userId: placeholderId },
            data: { userId },
          }),
          tx.protocolCommunityNote.updateMany({
            where: { userId: placeholderId },
            data: { userId },
          }),
          tx.protocolStakedClaim.updateMany({
            where: { userId: placeholderId },
            data: { userId },
          }),
          tx.protocolRevenueEvent.updateMany({
            where: { userId: placeholderId },
            data: { userId },
          }),
          tx.userWalletLedger.updateMany({
            where: { userId: placeholderId },
            data: { userId },
          }),
          tx.userWithdrawalRequest.updateMany({
            where: { userId: placeholderId },
            data: { userId },
          }),
        ]);

        // 6. Carry over accrued balances / reputation from placeholder user
        if (
          existing.karma !== 0 ||
          existing.protocolReputationScore !== 0 ||
          existing.agentReputationScore !== 0 ||
          existing.commentEarningsMicroUsdc !== BigInt(0) ||
          existing.reputationMicroUsdc !== BigInt(0) ||
          existing.tipJarMicroUsdc !== BigInt(0)
        ) {
          await tx.user.update({
            where: { id: userId },
            data: {
              karma: { increment: existing.karma },
              protocolReputationScore: { increment: existing.protocolReputationScore },
              agentReputationScore: { increment: existing.agentReputationScore },
              commentEarningsMicroUsdc: { increment: existing.commentEarningsMicroUsdc },
              reputationMicroUsdc: { increment: existing.reputationMicroUsdc },
              tipJarMicroUsdc: { increment: existing.tipJarMicroUsdc },
            },
          });
        }

        // 7. Delete placeholder row to release unique walletAddress
        await tx.user.delete({ where: { id: placeholderId } });
      }

      const updated = await tx.user.updateMany({
        where: { id: userId, walletAddress: null },
        data: { walletAddress: wallet },
      });
      return updated.count > 0;
    });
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

  // H-11: Only record canonical usernames in the map — never fabricate an 8-char wallet
  // prefix as a canonical username when the user has not set one.
  for (const item of items) {
    const key = authorDisplayKey(item.authorWallet, item.userId);
    const username =
      (item.userId ? nameById.get(item.userId) : undefined) ??
      nameByWallet.get(item.authorWallet);
    if (username) {
      out.set(key, username);
    }
  }
  return out;
}

export async function getUserByPrivyDid(privyDid: string) {
  return prisma.user.findUnique({ where: { privyDid } });
}
