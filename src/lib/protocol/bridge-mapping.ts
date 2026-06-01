import { prisma } from "@/lib/prisma";
import { targetHash, normalizeTargetId } from "@/lib/protocol/target";
import type { CommentTargetType } from "@/lib/protocol/constants";

export async function upsertBridgeMapping(input: {
  bridge: string;
  externalId: string;
  appId: string;
  targetType: CommentTargetType;
  targetId: string;
}) {
  const hash = targetHash(input.targetType, input.targetId);
  return prisma.protocolBridgeMapping.upsert({
    where: {
      bridge_externalId: { bridge: input.bridge, externalId: input.externalId },
    },
    create: {
      bridge: input.bridge,
      externalId: input.externalId,
      appId: input.appId,
      targetType: input.targetType,
      targetId: input.targetId,
      targetHash: hash,
    },
    update: {
      appId: input.appId,
      targetType: input.targetType,
      targetId: input.targetId,
      targetHash: hash,
    },
  });
}

export function bridgeTargetId(bridge: "farcaster" | "bluesky", externalId: string): string {
  const prefix = bridge === "farcaster" ? "farcaster:" : "bluesky:";
  return normalizeTargetId("url" as CommentTargetType, `${prefix}${externalId.trim()}`);
}
