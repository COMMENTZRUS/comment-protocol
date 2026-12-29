import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import nacl from "tweetnacl";
import { encodeBase58 } from "@commentzrus/protocol-sdk";

const prismaMocks = vi.hoisted(() => ({
  protocolComment: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  protocolCommentVote: {
    findMany: vi.fn(),
  },
  user: {
    findMany: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
  },
  poolExternalRanking: {
    upsert: vi.fn(),
  },
  prizePool: {
    findMany: vi.fn(async () => []),
  },
}));

const serviceMocks = vi.hoisted(() => ({
  getThreadByTargetHash: vi.fn(),
  getCommentById: vi.fn(),
  deleteProtocolCommentByAuthor: vi.fn(),
}));

const authMocks = vi.hoisted(() => ({
  getAuthedDbUser: vi.fn(),
  getAuthedDbUserWithMeta: vi.fn(),
}));

const privyMocks = vi.hoisted(() => ({
  verifyPrivyUserOwnsSolanaWallet: vi.fn(),
  getPrivyUserEthWallets: vi.fn(),
}));

const poolServiceMocks = vi.hoisted(() => ({
  ensurePrizePool: vi.fn(),
}));

const identityMocks = vi.hoisted(() => ({
  linkWalletToUser: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: prismaMocks }));
vi.mock("@/lib/protocol/service", () => serviceMocks);
vi.mock("@/lib/protocol/identity", () => identityMocks);
vi.mock("@/lib/auth-user", () => authMocks);
vi.mock("@/lib/privy", () => privyMocks);
vi.mock("@/lib/prize-pools/service", () => poolServiceMocks);
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, retryAfterSeconds: 0 })),
  getClientIp: vi.fn(() => "127.0.0.1"),
  rateLimitResponse: vi.fn(),
}));

import { buildContentSecurityPolicy, middleware } from "@/middleware";
import { GET as getThreadRoute } from "@/app/api/v1/thread/[targetHash]/route";
import { GET as getCommentRoute } from "@/app/api/v1/comment/[commentId]/route";
import { POST as syncRankingsRoute } from "@/app/api/v1/pools/sync-rankings/route";

describe("v3 audit fixes — CSP middleware & v1 API routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("H-V3-2 / M-V4-19: CSP drops unused panoramaprotocol.com, parses directives individually, and gates HSTS/upgrade-insecure-requests on production", () => {
    const parseDirectives = (csp: string): Map<string, string> => {
      const map = new Map<string, string>();
      for (const raw of csp.split(";")) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const idx = trimmed.indexOf(" ");
        if (idx === -1) {
          map.set(trimmed, "");
        } else {
          map.set(trimmed.slice(0, idx), trimmed.slice(idx + 1).trim());
        }
      }
      return map;
    };

    const prodCsp = buildContentSecurityPolicy("/podcasts", true);
    expect(prodCsp).not.toContain("https://panoramaprotocol.com");

    const prodMap = parseDirectives(prodCsp);
    const scriptSrc = prodMap.get("script-src") ?? "";
    expect(scriptSrc).not.toContain("https://panoramaprotocol.com");
    expect(scriptSrc).toContain("https://fairtradedata.org/sdk/ftdp-snippet.js");
    expect(scriptSrc.split(/\s+/)).not.toContain("https://fairtradedata.org");
    expect(scriptSrc).toContain("https://maps.gstatic.com");
    expect(scriptSrc).toContain("https://js.stripe.com");
    expect(scriptSrc).toContain("https://*.privy.io");
    expect(scriptSrc).not.toContain("https://player.vimeo.com");
    const connectSrc = prodMap.get("connect-src") ?? "";
    const connectTokens = connectSrc.split(/\s+/);
    expect(connectTokens).toContain("https://ftdp-node-production.up.railway.app");
    expect(connectTokens).not.toContain("https:");
    expect(connectTokens).not.toContain("wss:");
    expect(connectTokens).toContain("https://*.privy.io");
    expect(connectTokens).toContain("https://*.helius-rpc.com");
    expect(connectTokens).toContain("https://arweave.net");
    expect(connectTokens).toContain("https://gateway.pinata.cloud");

    const frameSrc = prodMap.get("frame-src") ?? "";
    expect(frameSrc).toContain("https://player.vimeo.com");
    expect(frameSrc).toContain("https://open.spotify.com");
    expect(frameSrc).toContain("https://w.soundcloud.com");
    expect(frameSrc).toContain("https://m.stripe.network");

    // child-src stays aligned with frame-src + blob:
    const childSrc = prodMap.get("child-src") ?? "";
    expect(childSrc).toContain("blob:");
    expect(childSrc).toContain("https://player.vimeo.com");
    expect(childSrc).toContain("https://open.spotify.com");
    expect(childSrc).toContain("https://w.soundcloud.com");
    expect(childSrc).toContain("https://m.stripe.network");

    expect(prodMap.has("upgrade-insecure-requests")).toBe(true);
    expect(prodMap.get("frame-ancestors")).toBe("'none'");

    // /api and /api/* receive strict sandboxed CSP
    expect(buildContentSecurityPolicy("/api", true)).toBe("default-src 'none'; sandbox");
    expect(buildContentSecurityPolicy("/api/v1/health", true)).toBe("default-src 'none'; sandbox");

    // /embed/* allows HTTPS framing in prod and omits X-Frame-Options
    const embedProdMap = parseDirectives(buildContentSecurityPolicy("/embed/thread", true));
    expect(embedProdMap.get("frame-ancestors")).toBe("https:");
    const embedDevMap = parseDirectives(buildContentSecurityPolicy("/embed/thread", false));
    expect(embedDevMap.get("frame-ancestors")).toContain("http://localhost:*");

    const devCsp = buildContentSecurityPolicy("/podcasts", false);
    expect(devCsp).not.toContain("upgrade-insecure-requests");

    // In test/dev NODE_ENV, middleware omits Strict-Transport-Security and upgrade-insecure-requests
    const req = new NextRequest("http://localhost:3000/podcasts");
    const res = middleware(req);
    expect(res.headers.get("Strict-Transport-Security")).toBeNull();
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Content-Security-Policy")).not.toContain("upgrade-insecure-requests");

    // In production NODE_ENV, middleware sets HSTS and upgrade-insecure-requests, and omits X-Frame-Options on /embed/*
    vi.stubEnv("NODE_ENV", "production");
    try {
      const prodRes = middleware(new NextRequest("https://www.commentprotocol.com/podcasts"));
      expect(prodRes.headers.get("Strict-Transport-Security")).toBe(
        "max-age=31536000; includeSubDomains",
      );
      expect(prodRes.headers.get("X-Frame-Options")).toBe("DENY");
      expect(prodRes.headers.get("Content-Security-Policy")).toContain("upgrade-insecure-requests");

      const embedRes = middleware(new NextRequest("https://www.commentprotocol.com/embed/demo"));
      expect(embedRes.headers.get("X-Frame-Options")).toBeNull();
      expect(embedRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors https:");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("M-V3-2: GET /api/v1/thread/[targetHash] filters viewerVotedIds strictly with value > 0", async () => {
    const hash = "a".repeat(64);
    serviceMocks.getThreadByTargetHash.mockResolvedValueOnce([
      { id: "cmt-1", replies: [{ id: "cmt-2", replies: [] }] },
    ]);
    authMocks.getAuthedDbUser.mockResolvedValueOnce({ id: "viewer-1" });
    prismaMocks.protocolCommentVote.findMany.mockResolvedValueOnce([{ commentId: "cmt-1" }]);

    const req = new NextRequest(`https://www.commentprotocol.com/api/v1/thread/${hash}?appId=topnews`, {
      headers: { Authorization: "Bearer tok", Origin: "https://topnews.network" },
    });
    const res = await getThreadRoute(req, { params: Promise.resolve({ targetHash: hash }) });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { viewerVotedIds: string[] };
    expect(json.viewerVotedIds).toEqual(["cmt-1"]);
    expect(prismaMocks.protocolCommentVote.findMany).toHaveBeenCalledWith({
      where: {
        userId: "viewer-1",
        commentId: { in: ["cmt-1", "cmt-2"] },
        value: { gt: 0 },
      },
      select: { commentId: true },
    });
  });

  it("#130: GET /api/v1/comment/[commentId] returns public comment with CORS and 404 when hidden/missing", async () => {
    serviceMocks.getCommentById.mockResolvedValueOnce({
      id: "cmt-123",
      cid: "bafycid123",
      appId: "topnews",
      client: "topnews-headline",
      targetType: "url",
      targetId: "https://topnews.network/crypto/headline/item-1",
      targetHash: "b".repeat(64),
      authorUsername: "alice",
      authorWallet: "WalletSigner1111111111111111111111111111111",
      authorOwnerWallet: "WalletOwner11111111111111111111111111111111",
      createdAt: "2026-12-26T10:00:00.000Z",
      score: 5,
      body: "Headline body",
      replies: [],
    });

    const reqOk = new NextRequest("https://www.commentprotocol.com/api/v1/comment/cmt-123", {
      headers: { Origin: "https://topnews.network" },
    });
    const resOk = await getCommentRoute(reqOk, { params: Promise.resolve({ commentId: "cmt-123" }) });
    expect(resOk.status).toBe(200);
    expect(resOk.headers.get("Access-Control-Allow-Origin")).toBe("https://topnews.network");
    const body = (await resOk.json()) as Record<string, unknown>;
    expect(body.id).toBe("cmt-123");
    expect(body.cid).toBe("bafycid123");
    expect(body.author).toBe("alice");
    expect(body.authorUsername).toBe("alice");
    expect(body.score).toBe(5);

    // Unknown or deleted/hidden returns 404
    serviceMocks.getCommentById.mockResolvedValueOnce(null);
    const reqMiss = new NextRequest("https://www.commentprotocol.com/api/v1/comment/cmt-deleted", {
      headers: { Origin: "https://topnews.network" },
    });
    const resMiss = await getCommentRoute(reqMiss, {
      params: Promise.resolve({ commentId: "cmt-deleted" }),
    });
    expect(resMiss.status).toBe(404);
  });

  it("L-V3-2: sync-rankings isolates username P2002 from verified wallet updates and canonicalizes board aliases", async () => {
    process.env.L2_RANKING_SYNC_SECRET = "test-sync-secret-long-enough-12345";
    const solWallet = encodeBase58(nacl.sign.keyPair().publicKey);

    prismaMocks.user.findMany.mockResolvedValueOnce([
      {
        id: "u-1",
        privyDid: "did:privy:u1",
        username: null,
        walletAddress: null,
        ethWalletAddress: null,
      },
    ]);
    // Simulate username collision P2002 on first update, while linkWalletToUser (L-5) succeeds
    prismaMocks.user.update.mockRejectedValueOnce(
      Object.assign(new Error("Unique username"), { code: "P2002" }),
    );
    identityMocks.linkWalletToUser.mockResolvedValueOnce(true);
    poolServiceMocks.ensurePrizePool.mockResolvedValueOnce({ id: "pool-podcasts" });
    prismaMocks.poolExternalRanking.upsert.mockResolvedValueOnce({});

    const req = new NextRequest("https://www.commentprotocol.com/api/v1/pools/sync-rankings", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-sync-secret-long-enough-12345",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        appId: "topnews",
        epochDate: "2026-12-25",
        boards: [
          {
            topicKey: "topnews:depin",
            entries: [
              {
                privyDid: "did:privy:u1",
                username: "taken_handle",
                walletAddress: solWallet,
                score: 10,
                commentCount: 2,
              },
            ],
          },
        ],
      }),
    });

    const res = await syncRankingsRoute(req);
    expect(res.status).toBe(200);

    // Verified wallet link via linkWalletToUser STILL ran despite username P2002!
    expect(prismaMocks.user.update).toHaveBeenCalledTimes(1);
    expect(prismaMocks.user.update).toHaveBeenNthCalledWith(1, {
      where: { id: "u-1" },
      data: { username: "taken_handle" },
    });
    expect(identityMocks.linkWalletToUser).toHaveBeenCalledTimes(1);
    expect(identityMocks.linkWalletToUser).toHaveBeenCalledWith("u-1", solWallet);

    // Alias topnews:depin canonicalized to topnews:podcasts (label "Podcasts")
    expect(poolServiceMocks.ensurePrizePool).toHaveBeenCalledWith(
      "board",
      "topnews:podcasts",
      "Podcasts",
    );
    delete process.env.L2_RANKING_SYNC_SECRET;
  });
});
