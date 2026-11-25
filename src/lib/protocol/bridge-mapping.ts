import { prisma } from "@/lib/prisma";
import { targetHash, normalizeTargetId } from "@/lib/protocol/target";
import type { CommentTargetType } from "@/lib/protocol/constants";

export class BridgeMappingConflictError extends Error {
  readonly status = 409;
  constructor(message = "Bridge mapping already exists for a different appId") {
    super(message);
    this.name = "BridgeMappingConflictError";
  }
}

export async function upsertBridgeMapping(input: {
  bridge: string;
  externalId: string;
  appId: string;
  targetType: CommentTargetType;
  targetId: string;
}) {
  const hash = targetHash(input.targetType, input.targetId);

  const existing = await prisma.protocolBridgeMapping.findUnique({
    where: {
      bridge_externalId: { bridge: input.bridge, externalId: input.externalId },
    },
  });
  if (existing) {
    if (existing.appId !== input.appId) {
      throw new BridgeMappingConflictError();
    }
    return existing;
  }

  try {
    return await prisma.protocolBridgeMapping.create({
      data: {
        bridge: input.bridge,
        externalId: input.externalId,
        appId: input.appId,
        targetType: input.targetType,
        targetId: input.targetId,
        targetHash: hash,
      },
    });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") {
      const raced = await prisma.protocolBridgeMapping.findUnique({
        where: {
          bridge_externalId: { bridge: input.bridge, externalId: input.externalId },
        },
      });
      if (raced && raced.appId === input.appId) {
        return raced;
      }
      throw new BridgeMappingConflictError();
    }
    throw err;
  }
}

export function bridgeTargetId(bridge: "farcaster" | "bluesky", externalId: string): string {
  const prefix = bridge === "farcaster" ? "farcaster:" : "bluesky:";
  return normalizeTargetId("url" as CommentTargetType, `${prefix}${externalId.trim()}`);
}
