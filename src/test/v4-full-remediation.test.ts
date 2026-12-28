import { createHash } from "node:crypto";
import nacl from "tweetnacl";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { encodeBase58 } from "@commentzrus/protocol-sdk";
import {
  buildRfc6962MerkleTree,
  getRfc6962MerkleProof,
  rfc6962LeafHash,
} from "@ftdp/da-anchor";

const mocks = vi.hoisted(() => ({
  prisma: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    user: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    extensionAuthCode: {
      create: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      deleteMany: vi.fn(),
    },
    protocolApp: {
      findUnique: vi.fn(),
    },
    protocolComment: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      groupBy: vi.fn(),
      count: vi.fn(),
    },
    protocolCommentVote: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    protocolCommentTip: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
    },
    protocolStakedClaim: {
      findFirst: vi.fn(),
    },
    protocolCommunityNote: {
      findFirst: vi.fn(),
      count: vi.fn(),
    },
    protocolThreadGate: {
      findUnique: vi.fn(),
    },
    protocolIpfsBlob: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    protocolRevenueEvent: {
      findUnique: vi.fn(),
    },
    domain: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    comment: {
      groupBy: vi.fn(),
    },
    meme: {
      groupBy: vi.fn(),
    },
    prizePoolDonation: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
    },
    prizePoolDistribution: {
      count: vi.fn(),
    },
    userWalletLedger: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    userWithdrawalRequest: {
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
    },
    reputationSnapshot: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    reputationSnapshotEntry: {
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    },
  },
  verifyBearerAccessToken: vi.fn(),
  verifyPrivyUserOwnsSolanaWallet: vi.fn(),
  getPrivyUserEthWallets: vi.fn(),
  fetchPrivyUserAccountsStrict: vi.fn(),
  checkSolanaUsdcAtaExists: vi.fn(),
  sendSolanaUsdcFromPrivyServerWallet: vi.fn(),
  sendEthUsdcFromPrivyServerWallet: vi.fn(),
  solanaRpc: vi.fn(),
  jsonRpcPost: vi.fn(),
  pinJsonObject: vi.fn(),
  uploadJsonToArweave: vi.fn(),
  anchorSolanaMemo: vi.fn(),
  computeUserStreaksBatch: vi.fn(),
  getAppPolicy: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/privy", () => ({
  verifyBearerAccessToken: mocks.verifyBearerAccessToken,
  verifyPrivyUserOwnsSolanaWallet: mocks.verifyPrivyUserOwnsSolanaWallet,
  getPrivyUserEthWallets: mocks.getPrivyUserEthWallets,
  getPrivyUserSolanaWallets: vi.fn(async () => []),
  fetchPrivyUserAccountsStrict: mocks.fetchPrivyUserAccountsStrict,
}));
vi.mock("@/lib/privy-server-wallets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/privy-server-wallets")>();
  return {
    ...actual,
    checkSolanaUsdcAtaExists: mocks.checkSolanaUsdcAtaExists,
    sendSolanaUsdcFromPrivyServerWallet: mocks.sendSolanaUsdcFromPrivyServerWallet,
    sendEthUsdcFromPrivyServerWallet: mocks.sendEthUsdcFromPrivyServerWallet,
    getPrivySolanaServerWallet: vi.fn(() => null),
    getPrivyEthServerWallet: vi.fn(() => null),
    signAndSendSolanaTxViaPrivy: vi.fn(),
  };
});
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getClientIp: vi.fn(() => "203.0.113.99"),
  rateLimitResponse: vi.fn(
    (retryAfter: number, extraHeaders?: HeadersInit) =>
      new Response(JSON.stringify({ error: "Too many requests", retryAfter }), {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          ...(extraHeaders as Record<string, string>),
        },
      }),
  ),
}));
vi.mock("@/lib/redis", () => ({
  getRedis: vi.fn(() => null),
}));
vi.mock("@/lib/solana-json-rpc", () => ({
  solanaRpc: mocks.solanaRpc,
  jsonRpcPost: mocks.jsonRpcPost,
  getSolanaRpcUrl: vi.fn(() => "https://rpc.example.com"),
}));
vi.mock("@/lib/protocol/ipfs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/protocol/ipfs")>();
  return {
    ...actual,
    pinJsonObject: mocks.pinJsonObject,
  };
});
vi.mock("@/lib/protocol/arweave", () => ({
  uploadJsonToArweave: mocks.uploadJsonToArweave,
  arweaveTxUrl: (id: string) => `https://arweave.net/${id}`,
}));
vi.mock("@/lib/protocol/committer", () => ({
  anchorSolanaMemo: mocks.anchorSolanaMemo,
}));
vi.mock("@/lib/streak", () => ({
  computeUserStreaksBatch: mocks.computeUserStreaksBatch,
}));
vi.mock("@/lib/protocol/app-policy", () => ({
  getAppPolicy: mocks.getAppPolicy,
}));

import { getAuthedDbUserWithMeta } from "@/lib/auth-user";
import {
  buildExtensionCodeExchangePopMessage,
  signExtensionSessionToken,
  verifyExtensionSessionToken,
} from "@/lib/extension-session";
import {
  PreBroadcastError,
  UnconfirmedBroadcastError,
} from "@/lib/privy-server-wallets";
import {
  buildSyncUserProfileFromSnapshotInstruction,
  findConfigPda,
  findReputationSnapshotPda,
  findUserProfilePda,
  findUserProfileSnapshotStatePda,
  ixDiscriminator,
} from "@/lib/protocol/anchor-instructions";
import {
  isPrivateTopNewsBoardTarget,
  isTopNewsHeadlineTarget,
} from "@/lib/protocol/category";
import { buildSignatureMessage } from "@/lib/protocol/canonical-comment";
import {
  bytesToHex,
  encodeReputationLeafV1,
  expectedMerkleDepth,
  verifyReputationMerkleProof,
} from "@/lib/protocol/reputation-leaf";
import {
  createAndAnchorReputationSnapshot,
  ONCHAIN_SNAPSHOT_MIN_LEN,
  ONCHAIN_SNAPSHOT_ROOT_OFFSET,
  SnapshotRootConflictError,
} from "@/lib/protocol/reputation-snapshot";
import { ingestSignedComment, PermanentValidationError } from "@/lib/protocol/service";
import { targetHash } from "@/lib/protocol/target";
import { confirmCommentTip, TipError } from "@/lib/protocol/tips";
import { verifyDomainMintUsdcPayment } from "@/lib/prize-pools/service";
import { verifyEthUsdcDeposit } from "@/lib/prize-pools/verify-usdc";
import { POST as postWithdraw } from "@/app/api/wallets/me/withdraw/route";
import { POST as postPoolClaim } from "@/app/api/pools/claim/route";
import { POST as postAdminModerate } from "@/app/api/admin/protocol/moderate/route";
import { POST as postWorldIdConfirm } from "@/app/api/v1/humanity/worldid/confirm/route";
import { DELETE as deleteExtensionSession } from "@/app/api/v1/extension/session/route";
import { POST as postExtensionSessionCode } from "@/app/api/v1/extension/session/code/route";
import { POST as postExtensionSessionExchange } from "@/app/api/v1/extension/session/exchange/route";
import { POST as postSolanaRpc } from "@/app/api/solana/rpc/route";
import { POST as postDomains } from "@/app/api/domains/route";

function makeSignedComment(kp: nacl.SignKeyPair, targetUrl: string, nonce = "v4_nonce_12345678") {
  const author = encodeBase58(kp.publicKey);
  const tHash = targetHash("url", targetUrl);
  const unsigned = {
    protocol: "comment-protocol" as const,
    schema: "comment.v1" as const,
    author,
    target: { type: "url" as const, id: targetUrl },
    target_hash: tHash,
    parent: null,
    body: "V4 remediation verification comment",
    body_format: "plain_text" as const,
    created_at: new Date().toISOString(),
    nonce,
    client: "extension",
  };
  const msg = buildSignatureMessage(unsigned);
  const sig = encodeBase58(nacl.sign.detached(new TextEncoder().encode(msg), kp.secretKey));
  return { ...unsigned, signature: sig };
}

function buildOnChainSnapshotBuffer(params: {
  discriminator?: Buffer;
  configPda: PublicKey;
  authority: PublicKey;
  epochYyyymmdd: number;
  reputationRoot: Buffer;
  manifestCidHash?: Buffer;
  leafCount?: number;
  recordedAt?: bigint;
  bump?: number;
  /** Optional 32-byte payload written at the old buggy offset 44 to prove offset 76 is read. */
  decoyRootAt44?: Buffer;
}): Buffer {
  const disc =
    params.discriminator ??
    createHash("sha256").update("account:ReputationSnapshot").digest().subarray(0, 8);
  const buf = Buffer.alloc(ONCHAIN_SNAPSHOT_MIN_LEN, 0);
  disc.copy(buf, 0);
  params.configPda.toBuffer().copy(buf, 8);
  params.authority.toBuffer().copy(buf, 40);
  if (params.decoyRootAt44) {
    params.decoyRootAt44.copy(buf, 44, 0, 28);
  }
  buf.writeUInt32LE(params.epochYyyymmdd, 72);
  params.reputationRoot.copy(buf, ONCHAIN_SNAPSHOT_ROOT_OFFSET);
  (params.manifestCidHash ?? Buffer.alloc(32, 0xaa)).copy(buf, 108);
  buf.writeUInt32LE(params.leafCount ?? 1, 140);
  buf.writeBigInt64LE(params.recordedAt ?? BigInt(Math.floor(Date.now() / 1000)), 144);
  buf[152] = params.bump ?? 255;
  return buf;
}

describe("v4 Full Audit Remediation Verification Suite", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);

    process.env.EXTENSION_SESSION_SECRET = "v4-test-extension-secret-32-chars-min!!";
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    mocks.getAppPolicy.mockResolvedValue({ treasuryWallet: null, allowAgents: true });
    mocks.getPrivyUserEthWallets.mockResolvedValue([]);
    mocks.verifyPrivyUserOwnsSolanaWallet.mockResolvedValue(false);
    mocks.prisma.protocolCommentVote.findFirst.mockResolvedValue(null);
    mocks.prisma.protocolStakedClaim.findFirst.mockResolvedValue(null);
    mocks.prisma.protocolCommunityNote.findFirst.mockResolvedValue(null);
    mocks.prisma.protocolThreadGate.findUnique.mockResolvedValue(null);
    mocks.prisma.protocolIpfsBlob.upsert.mockResolvedValue({ cid: "bafy-test" });
    mocks.computeUserStreaksBatch.mockResolvedValue(new Map());
    mocks.uploadJsonToArweave.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
  });

  // ── C-V4-03 ────────────────────────────────────────────────────────────────
  describe("C-V4-03: Extension session privilege isolation, 2-step code exchange, and versioned revocation", () => {
    it("rejects ext_v1. session tokens with HTTP 403 on /withdraw, /pools/claim, /admin/protocol/moderate, and /humanity/worldid/confirm", async () => {
      const extKp = nacl.sign.keyPair();
      const extPubkey = encodeBase58(extKp.publicKey);
      const userDid = "did:privy:admin_user_1";
      process.env.PROTOCOL_ADMIN_DIDS = userDid;
      process.env.WORLD_ID_APP_ID = "app_test_worldid";
      process.env.WORLD_ID_ACTION = "verify-human";

      const { token: extToken } = signExtensionSessionToken({
        userId: "u_ext_1",
        privyDid: userDid,
        extPubkey,
        ver: 0,
      });
      const extAuth = `Bearer ${extToken}`;

      // 1. POST /api/wallets/me/withdraw -> 403
      const withdrawRes = await postWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw", {
          method: "POST",
          headers: { Authorization: extAuth, "Content-Type": "application/json" },
          body: JSON.stringify({
            chain: "solana",
            amountUsdc: "10.00",
            destinationAddress: extPubkey,
          }),
        }),
      );
      expect(withdrawRes.status).toBe(403);

      // 2. POST /api/pools/claim (on-chain mode) -> 403
      const claimRes = await postPoolClaim(
        new NextRequest("https://www.commentprotocol.com/api/pools/claim", {
          method: "POST",
          headers: { Authorization: extAuth, "Content-Type": "application/json" },
          body: JSON.stringify({ chain: "solana", destinationAddress: extPubkey }),
        }),
      );
      expect(claimRes.status).toBe(403);

      // 3. POST /api/admin/protocol/moderate (even if Privy DID is in PROTOCOL_ADMIN_DIDS) -> 403
      const modRes = await postAdminModerate(
        new NextRequest("https://www.commentprotocol.com/api/admin/protocol/moderate", {
          method: "POST",
          headers: { Authorization: extAuth, "Content-Type": "application/json" },
          body: JSON.stringify({ commentId: "cmt_1", action: "hide" }),
        }),
      );
      expect(modRes.status).toBe(403);

      // 4. POST /api/v1/humanity/worldid/confirm -> 403
      const worldIdRes = await postWorldIdConfirm(
        new NextRequest("https://www.commentprotocol.com/api/v1/humanity/worldid/confirm", {
          method: "POST",
          headers: { Authorization: extAuth, "Content-Type": "application/json" },
          body: JSON.stringify({
            wallet: extPubkey,
            proof: "0xproof",
            merkleRoot: "0xroot",
            nullifierHash: "0xnullifier1234",
            verificationLevel: "orb",
          }),
        }),
      );
      expect(worldIdRes.status).toBe(403);

      // Direct Privy token verification MUST NOT even have been invoked for ext_v1. tokens
      expect(mocks.verifyBearerAccessToken).not.toHaveBeenCalled();
    });

    it("completes 2-step /extension/session/code + /exchange with Ed25519 PoP, blocks code & nonce replay, and revokes via DELETE /extension/session", async () => {
      const extKp = nacl.sign.keyPair();
      const wrongKp = nacl.sign.keyPair();
      const extPubkey = encodeBase58(extKp.publicKey);
      const userWallet = Keypair.generate().publicKey.toBase58();
      const state = "ext_oauth_state_0123456789abcdef";

      const dbUser = {
        id: "u_ext_flow",
        privyDid: "did:privy:ext_flow",
        username: "ext_alice",
        walletAddress: userWallet,
        ethWalletAddress: "0x1111111111111111111111111111111111111111",
        karma: 42,
        humanityTier: 1,
        extSessionVersion: 0,
      };

      mocks.verifyBearerAccessToken.mockResolvedValue({ userId: dbUser.privyDid });
      mocks.prisma.user.findUnique.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
        if (args.where?.privyDid === dbUser.privyDid || args.where?.id === dbUser.id) {
          return dbUser;
        }
        // Collision lookup by walletAddress -> no conflict
        return null;
      });
      mocks.prisma.protocolComment.findFirst.mockResolvedValue(null);

      let storedCodeRow: {
        codeHash: string;
        userId: string;
        extPubkey: string;
        state: string;
        expiresAt: Date;
        usedAt: Date | null;
      } | null = null;
      mocks.prisma.extensionAuthCode.create.mockImplementationOnce(
        async ({ data }: { data: NonNullable<typeof storedCodeRow> }) => {
          storedCodeRow = { ...data, usedAt: null };
          return storedCodeRow;
        },
      );

      // Step 1: Mint one-time authorization code via Privy Bearer JWT
      const codeRes = await postExtensionSessionCode(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session/code", {
          method: "POST",
          headers: {
            Authorization: "Bearer privy_jwt_valid",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ extPubkey, state }),
        }),
      );
      expect(codeRes.status).toBe(200);
      const codeJson = (await codeRes.json()) as { ok: boolean; code: string; expiresAt: string };
      expect(codeJson.ok).toBe(true);
      expect(codeJson.code).toMatch(/^[a-f0-9]{64}$/);
      expect(storedCodeRow).not.toBeNull();
      expect(storedCodeRow!.codeHash).toBe(
        createHash("sha256").update(codeJson.code, "utf8").digest("hex"),
      );

      const ts = new Date().toISOString();
      const nonce1 = "exchange_nonce_11111111";

      // Step 2a: Wrong Ed25519 key signature fails PoP with HTTP 401
      const wrongPopMsg = buildExtensionCodeExchangePopMessage({
        code: codeJson.code,
        extPubkey,
        state,
        timestamp: ts,
        nonce: nonce1,
      });
      const wrongSig = encodeBase58(
        nacl.sign.detached(new TextEncoder().encode(wrongPopMsg), wrongKp.secretKey),
      );
      const badPopRes = await postExtensionSessionExchange(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: codeJson.code,
            state,
            extPubkey,
            popSignature: wrongSig,
            popTimestamp: ts,
            popNonce: nonce1,
          }),
        }),
      );
      expect(badPopRes.status).toBe(401);

      // Step 2b: Valid Ed25519 PoP consumes one-time code atomically and issues scoped ext_v1. token
      const validSig = encodeBase58(
        nacl.sign.detached(new TextEncoder().encode(wrongPopMsg), extKp.secretKey),
      );
      mocks.prisma.extensionAuthCode.updateMany.mockImplementation(
        async ({ where, data }: { where: Record<string, unknown>; data: { usedAt: Date } }) => {
          if (
            storedCodeRow &&
            storedCodeRow.codeHash === where.codeHash &&
            storedCodeRow.state === where.state &&
            storedCodeRow.extPubkey === where.extPubkey &&
            storedCodeRow.usedAt === null
          ) {
            storedCodeRow.usedAt = data.usedAt;
            return { count: 1 };
          }
          return { count: 0 };
        },
      );
      mocks.prisma.extensionAuthCode.findUnique.mockImplementation(async () =>
        storedCodeRow ? { ...storedCodeRow, user: dbUser } : null,
      );

      const exchangeRes = await postExtensionSessionExchange(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: codeJson.code,
            state,
            extPubkey,
            popSignature: validSig,
            popTimestamp: ts,
            popNonce: nonce1,
          }),
        }),
      );
      expect(exchangeRes.status).toBe(200);
      const exchangeJson = (await exchangeRes.json()) as {
        ok: boolean;
        sessionToken: string;
      };
      expect(exchangeJson.ok).toBe(true);
      expect(exchangeJson.sessionToken.startsWith("ext_v1.")).toBe(true);

      const decoded = verifyExtensionSessionToken(exchangeJson.sessionToken);
      expect(decoded).toMatchObject({
        uid: dbUser.id,
        did: dbUser.privyDid,
        epk: extPubkey,
        scope: "protocol",
        ver: 0,
      });

      // Step 2c: Replaying the exact same PoP nonce is rejected with HTTP 409
      const replayNonceRes = await postExtensionSessionExchange(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: codeJson.code,
            state,
            extPubkey,
            popSignature: validSig,
            popTimestamp: ts,
            popNonce: nonce1,
          }),
        }),
      );
      expect(replayNonceRes.status).toBe(409);

      // Step 2d: Replaying the consumed auth code with a fresh PoP nonce is rejected with HTTP 401
      const nonce2 = "exchange_nonce_22222222";
      const freshPopMsg = buildExtensionCodeExchangePopMessage({
        code: codeJson.code,
        extPubkey,
        state,
        timestamp: ts,
        nonce: nonce2,
      });
      const freshSig = encodeBase58(
        nacl.sign.detached(new TextEncoder().encode(freshPopMsg), extKp.secretKey),
      );
      const replayCodeRes = await postExtensionSessionExchange(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: codeJson.code,
            state,
            extPubkey,
            popSignature: freshSig,
            popTimestamp: ts,
            popNonce: nonce2,
          }),
        }),
      );
      expect(replayCodeRes.status).toBe(401);

      // Token works before revocation
      const authedBefore = await getAuthedDbUserWithMeta(`Bearer ${exchangeJson.sessionToken}`);
      expect(authedBefore?.user.id).toBe(dbUser.id);
      expect(authedBefore?.verifiedExtPubkey).toBe(extPubkey);

      // Step 3: DELETE /api/v1/extension/session bumps extSessionVersion and invalidates existing tokens
      mocks.prisma.user.update.mockImplementationOnce(async () => {
        dbUser.extSessionVersion += 1;
        return { extSessionVersion: dbUser.extSessionVersion };
      });
      mocks.prisma.extensionAuthCode.deleteMany.mockResolvedValueOnce({ count: 0 });

      const revokeRes = await deleteExtensionSession(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${exchangeJson.sessionToken}` },
        }),
      );
      expect(revokeRes.status).toBe(200);
      const revokeJson = (await revokeRes.json()) as {
        ok: boolean;
        revoked: boolean;
        extSessionVersion: number;
      };
      expect(revokeJson).toEqual({ ok: true, revoked: true, extSessionVersion: 1 });
      expect(mocks.prisma.user.update).toHaveBeenCalledWith({
        where: { id: dbUser.id },
        data: { extSessionVersion: { increment: 1 } },
        select: { extSessionVersion: true },
      });

      // Previously issued ver:0 token is immediately rejected by getAuthedDbUserWithMeta
      const authedAfter = await getAuthedDbUserWithMeta(`Bearer ${exchangeJson.sessionToken}`);
      expect(authedAfter).toBeNull();
    });
  });

  // ── C-V4-01 & C-V4-02 ──────────────────────────────────────────────────────
  describe("C-V4-01 & C-V4-02: Withdrawal broadcast safety, wallet ownership, minimum thresholds & ATA gate", () => {
    const destSol = Keypair.generate().publicKey.toBase58();
    const userRow = {
      id: "u_wd_v4",
      privyDid: "did:privy:wd_v4",
      walletAddress: destSol,
      ethWalletAddress: "0x2222222222222222222222222222222222222222",
      humanityTier: 1,
    };

    beforeEach(() => {
      mocks.verifyBearerAccessToken.mockResolvedValue({ userId: userRow.privyDid });
      mocks.prisma.user.findUnique.mockResolvedValue(userRow);
    });

    it("C-V4-01: persists payoutTxHash without refunding on UnconfirmedBroadcastError vs refunds on PreBroadcastError", async () => {
      mocks.verifyPrivyUserOwnsSolanaWallet.mockResolvedValue(true);
      mocks.checkSolanaUsdcAtaExists.mockResolvedValue({ ok: true, exists: true });

      // 1. UnconfirmedBroadcastError -> HTTP 202, persists payoutTxHash, NEVER refunds user balance
      const unconfirmedSig = "6".repeat(88);
      mocks.prisma.$transaction
        .mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => unknown) => fn(mocks.prisma))
        .mockImplementationOnce(async (ops: Promise<unknown>[]) => Promise.all(ops));
      mocks.prisma.$executeRaw.mockResolvedValueOnce(1);
      mocks.prisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      mocks.prisma.userWithdrawalRequest.create.mockResolvedValueOnce({
        id: "wd_unconf",
        createdAt: new Date("2026-12-28T00:00:00Z"),
      });
      mocks.prisma.userWalletLedger.create.mockResolvedValueOnce({ id: "led_unconf" });
      mocks.prisma.userWithdrawalRequest.updateMany.mockResolvedValueOnce({ count: 1 });
      mocks.prisma.userWalletLedger.update.mockResolvedValueOnce({ id: "led_unconf" });
      mocks.sendSolanaUsdcFromPrivyServerWallet.mockRejectedValueOnce(
        new UnconfirmedBroadcastError(unconfirmedSig, "Confirmation timed out", {
          chain: "solana",
          lastValidBlockHeight: 420_000,
        }),
      );

      const unconfRes = await postWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw", {
          method: "POST",
          headers: { Authorization: "Bearer privy_ok", "Content-Type": "application/json" },
          body: JSON.stringify({
            chain: "solana",
            amountUsdc: "10.00",
            destinationAddress: destSol,
          }),
        }),
      );
      expect(unconfRes.status).toBe(202);
      const unconfJson = (await unconfRes.json()) as {
        pending: boolean;
        withdrawal: { id: string; status: string; payoutTxHash: string | null };
      };
      expect(unconfJson.pending).toBe(true);
      expect(unconfJson.withdrawal).toMatchObject({
        id: "wd_unconf",
        status: "processing",
        payoutTxHash: unconfirmedSig,
      });
      expect(mocks.prisma.userWithdrawalRequest.updateMany).toHaveBeenCalledWith({
        where: { id: "wd_unconf", status: "processing", payoutTxHash: null },
        data: { payoutTxHash: unconfirmedSig },
      });
      expect(mocks.prisma.user.update).not.toHaveBeenCalled();

      // 2. PreBroadcastError -> HTTP 502, transitions to rejected & atomically refunds Comment Earnings
      mocks.prisma.$transaction
        .mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => unknown) => fn(mocks.prisma))
        .mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => unknown) => fn(mocks.prisma));
      mocks.prisma.$executeRaw.mockResolvedValueOnce(1);
      mocks.prisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      mocks.prisma.userWithdrawalRequest.create.mockResolvedValueOnce({
        id: "wd_pre",
        createdAt: new Date("2026-12-28T00:05:00Z"),
      });
      mocks.prisma.userWalletLedger.create
        .mockResolvedValueOnce({ id: "led_pre" })
        .mockResolvedValueOnce({ id: "led_refund" });
      mocks.prisma.userWithdrawalRequest.updateMany.mockResolvedValueOnce({ count: 1 });
      mocks.prisma.user.update.mockResolvedValueOnce({ id: userRow.id });
      mocks.sendSolanaUsdcFromPrivyServerWallet.mockRejectedValueOnce(
        new PreBroadcastError("Simulation failed before broadcast"),
      );

      const preRes = await postWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw", {
          method: "POST",
          headers: { Authorization: "Bearer privy_ok", "Content-Type": "application/json" },
          body: JSON.stringify({
            chain: "solana",
            amountUsdc: "10.00",
            destinationAddress: destSol,
          }),
        }),
      );
      expect(preRes.status).toBe(502);
      expect(mocks.prisma.user.update).toHaveBeenCalledWith({
        where: { id: userRow.id },
        data: { commentEarningsMicroUsdc: { increment: BigInt(10_000_000) } },
      });
      expect(mocks.prisma.userWalletLedger.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            kind: "withdrawal_refunded",
            amountMicroUsdc: BigInt(10_000_000),
          }),
        }),
      );
    });

    it("C-V4-02: blocks below-minimum amounts, unowned destination wallets, and missing Solana USDC ATAs", async () => {
      // 1. Below $5.00 Solana minimum -> 400
      const lowSolRes = await postWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw", {
          method: "POST",
          headers: { Authorization: "Bearer privy_ok", "Content-Type": "application/json" },
          body: JSON.stringify({
            chain: "solana",
            amountUsdc: "4.99",
            destinationAddress: destSol,
          }),
        }),
      );
      expect(lowSolRes.status).toBe(400);
      expect((await lowSolRes.json()).error).toContain("$5.00");

      // 2. Below $25.00 Ethereum minimum -> 400
      const lowEthRes = await postWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw", {
          method: "POST",
          headers: { Authorization: "Bearer privy_ok", "Content-Type": "application/json" },
          body: JSON.stringify({
            chain: "ethereum",
            amountUsdc: "24.99",
            destinationAddress: "0x2222222222222222222222222222222222222222",
          }),
        }),
      );
      expect(lowEthRes.status).toBe(400);
      expect((await lowEthRes.json()).error).toContain("$25.00");

      // 3. Unowned Solana destination wallet -> 403
      mocks.verifyPrivyUserOwnsSolanaWallet.mockResolvedValueOnce(false);
      const unownedRes = await postWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw", {
          method: "POST",
          headers: { Authorization: "Bearer privy_ok", "Content-Type": "application/json" },
          body: JSON.stringify({
            chain: "solana",
            amountUsdc: "10.00",
            destinationAddress: Keypair.generate().publicKey.toBase58(),
          }),
        }),
      );
      expect(unownedRes.status).toBe(403);

      // 4. Owned Solana wallet without initialized USDC ATA -> 400 before debiting
      mocks.verifyPrivyUserOwnsSolanaWallet.mockResolvedValueOnce(true);
      mocks.checkSolanaUsdcAtaExists.mockResolvedValueOnce({ ok: true, exists: false });
      const missingAtaRes = await postWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw", {
          method: "POST",
          headers: { Authorization: "Bearer privy_ok", "Content-Type": "application/json" },
          body: JSON.stringify({
            chain: "solana",
            amountUsdc: "10.00",
            destinationAddress: destSol,
          }),
        }),
      );
      expect(missingAtaRes.status).toBe(400);
      expect((await missingAtaRes.json()).error).toContain("USDC token account");
      expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  // ── C-V4-09 ────────────────────────────────────────────────────────────────
  describe("C-V4-09: ReputationSnapshot 153B PDA offset 76, discriminator check & 6-account sync ABI", () => {
    it("reads ReputationSnapshot root strictly at offset 76 (not 44), validates Anchor discriminator, and emits 6-account sync_user_profile_from_snapshot", async () => {
      expect(ONCHAIN_SNAPSHOT_ROOT_OFFSET).toBe(76);
      expect(ONCHAIN_SNAPSHOT_MIN_LEN).toBe(153);

      const programId = new PublicKey("3ft8KQ6hA98SdfH3j8RDVpfpFCHpzoZn4zsVRUzVaPdY");
      const configPda = findConfigPda(programId, "commentzrus-prod");
      const authority = Keypair.generate().publicKey;
      const walletKp = Keypair.generate();
      const wallet = walletKp.publicKey.toBase58();
      const epochDate = "2026-12-28";
      const epochYyyymmdd = 20261228;

      process.env.REPUTATION_PDA_SYNC_ENABLED = "true";
      process.env.COMMENT_PROTOCOL_PROGRAM_ID = programId.toBase58();
      process.env.COMMENT_PROTOCOL_CONFIG_ID = "commentzrus-prod";
      delete process.env.TOPNEWS_SNAPSHOT_FEED_SECRET;
      delete process.env.L2_RANKING_SYNC_SECRET;

      // Build the exact root createAndAnchorReputationSnapshot will compute for our single user
      const expectedLeaf = encodeReputationLeafV1({
        epochYyyymmdd,
        wallet,
        karma: BigInt(10),
        reputationMicroUsdc: BigInt(0),
        commentCount: 0,
        upvotesReceived: 0,
        downvotesReceived: 0,
        streakDays: 0,
        humanityVerified: false,
        gitcoinVerified: false,
        og69Verified: false,
      });
      const expectedRootBuf = Buffer.from(
        buildRfc6962MerkleTree([rfc6962LeafHash(Buffer.from(expectedLeaf))]).root,
      );
      const mismatchedRootBuf = Buffer.alloc(32, 0xee);

      const setupSnapshotDbMocks = () => {
        mocks.prisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
        mocks.prisma.user.findMany.mockResolvedValueOnce([
          {
            id: "u_snap_1",
            username: "snap_alice",
            walletAddress: wallet,
            ethWalletAddress: null,
            karma: 10,
            protocolReputationScore: 0,
            reputationMicroUsdc: BigInt(0),
            humanityVerified: false,
            humanityExpiresAt: null,
            gitcoinVerified: false,
            gitcoinExpiresAt: null,
            og69Verified: false,
          },
        ]);
        mocks.prisma.comment.groupBy.mockResolvedValueOnce([]);
        mocks.prisma.meme.groupBy.mockResolvedValueOnce([]);
        mocks.prisma.protocolComment.groupBy
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([]);
      };

      // Case A: 153-byte on-chain account has matching root placed at legacy buggy offset 44,
      // but a DIFFERENT root at real offset 76 -> MUST throw SnapshotRootConflictError before IPFS/Memo!
      setupSnapshotDbMocks();
      const conflictBuf = buildOnChainSnapshotBuffer({
        configPda,
        authority,
        epochYyyymmdd,
        reputationRoot: mismatchedRootBuf,
        decoyRootAt44: expectedRootBuf,
      });
      const getAcctSpy = vi
        .spyOn(Connection.prototype, "getAccountInfo")
        .mockResolvedValueOnce({
          data: conflictBuf,
          executable: false,
          lamports: 1_000_000,
          owner: programId,
        });

      await expect(createAndAnchorReputationSnapshot(epochDate)).rejects.toBeInstanceOf(
        SnapshotRootConflictError,
      );
      expect(mocks.pinJsonObject).not.toHaveBeenCalled();
      expect(mocks.anchorSolanaMemo).not.toHaveBeenCalled();

      // Case B: Invalid Anchor discriminator on existing 153-byte PDA with force: true -> SnapshotRootConflictError
      setupSnapshotDbMocks();
      const badDiscBuf = buildOnChainSnapshotBuffer({
        discriminator: Buffer.alloc(8, 0xff),
        configPda,
        authority,
        epochYyyymmdd,
        reputationRoot: expectedRootBuf,
      });
      getAcctSpy.mockResolvedValueOnce({
        data: badDiscBuf,
        executable: false,
        lamports: 1_000_000,
        owner: programId,
      });
      await expect(
        createAndAnchorReputationSnapshot(epochDate, { force: true }),
      ).rejects.toBeInstanceOf(SnapshotRootConflictError);

      // Case C: 6-account buildSyncUserProfileFromSnapshotInstruction parity
      const snapshotPda = findReputationSnapshotPda(programId, configPda, epochYyyymmdd);
      const userProfilePda = findUserProfilePda(programId, configPda, walletKp.publicKey);
      const profileSnapshotStatePda = findUserProfileSnapshotStatePda(
        programId,
        configPda,
        walletKp.publicKey,
      );
      const payer = Keypair.generate().publicKey;
      const sibling = new Uint8Array(32).fill(0x42);

      const ix = buildSyncUserProfileFromSnapshotInstruction({
        programId,
        configPda,
        reputationSnapshotPda: snapshotPda,
        userProfilePda,
        payer,
        userOwner: walletKp.publicKey,
        epochYyyymmdd,
        leafBytes: expectedLeaf,
        leafIndex: 0,
        merkleProof: [sibling],
      });

      expect(ix.keys).toHaveLength(6);
      expect(ix.keys.map((k) => k.pubkey.toBase58())).toEqual([
        configPda.toBase58(),
        snapshotPda.toBase58(),
        userProfilePda.toBase58(),
        payer.toBase58(),
        profileSnapshotStatePda.toBase58(),
        SystemProgram.programId.toBase58(),
      ]);
      expect(ix.keys.map((k) => [k.isSigner, k.isWritable])).toEqual([
        [false, false],
        [false, false],
        [false, true],
        [true, true],
        [false, true],
        [false, false],
      ]);
      // Discriminator (8) + epoch (4) + leaf (77) + leafIndex (4) + vecLen (4) + 1*32 = 129 bytes
      expect(ix.data.length).toBe(8 + 4 + 77 + 4 + 4 + 32);
      expect(ix.data.subarray(0, 8)).toEqual(ixDiscriminator("sync_user_profile_from_snapshot"));
      expect(ix.data.readUInt32LE(8)).toBe(epochYyyymmdd);
      expect(ix.data.readUInt32LE(8 + 4 + 77)).toBe(0);
      expect(ix.data.readUInt32LE(8 + 4 + 77 + 4)).toBe(1);
    });
  });

  // ── H-V4-07 ────────────────────────────────────────────────────────────────
  describe("H-V4-07: /api/solana/rpc proxy hardening", () => {
    it("rejects unauthenticated cross-origin calls, text/plain Content-Type, and oversized getSignatureStatuses batches", async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      // 1. text/plain Content-Type -> 415
      const textRes = await postSolanaRpc(
        new NextRequest("https://www.commentprotocol.com/api/solana/rpc", {
          method: "POST",
          headers: {
            "Content-Type": "text/plain",
            Origin: "https://www.commentprotocol.com",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
        }),
      );
      expect(textRes.status).toBe(415);

      // 2. Unauthenticated cross-origin POST -> 403
      const crossOriginRes = await postSolanaRpc(
        new NextRequest("https://www.commentprotocol.com/api/solana/rpc", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://attacker.example",
            "Sec-Fetch-Site": "cross-site",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
        }),
      );
      expect(crossOriginRes.status).toBe(403);

      // 3. Oversized getSignatureStatuses batch (> 5 signatures) -> 400
      const sixSigs = Array.from({ length: 6 }, (_, i) =>
        encodeBase58(new Uint8Array(64).fill(i + 1)),
      );
      const oversizedRes = await postSolanaRpc(
        new NextRequest("https://www.commentprotocol.com/api/solana/rpc", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://www.commentprotocol.com",
            "Sec-Fetch-Site": "same-origin",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "getSignatureStatuses",
            params: [sixSigs],
          }),
        }),
      );
      expect(oversizedRes.status).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  // ── H-V4-12 ────────────────────────────────────────────────────────────────
  describe("H-V4-12: confirmCommentTip rejects self-tips and stale/predating blockTime", () => {
    it("rejects self-tip by wallet or userId and rejects >24h stale or predating blockTime", async () => {
      const authorWallet = Keypair.generate().publicKey.toBase58();
      const tipperWallet = Keypair.generate().publicKey.toBase58();
      const txSig = encodeBase58(new Uint8Array(64).fill(9));
      const commentCreatedAt = new Date(Date.now() - 10 * 60 * 1000); // 10 min ago

      const commentRow = {
        id: "cmt_tip_1",
        appId: "topnews",
        authorWallet,
        isDelegatedSigner: false,
        userId: "user_author",
        createdAt: commentCreatedAt,
        user: { walletAddress: authorWallet },
        app: { tippingEnabled: true, tipFeeBps: 0 },
      };
      mocks.prisma.protocolComment.findUnique.mockResolvedValue(commentRow);
      mocks.prisma.protocolCommentTip.findMany.mockResolvedValue([]);
      mocks.prisma.protocolCommentTip.findUnique.mockResolvedValue(null);

      // 1. Self-tip by matching wallet -> TipError("Cannot tip your own comment")
      await expect(
        confirmCommentTip({
          commentId: "cmt_tip_1",
          fromWallet: authorWallet,
          mint: "SOL",
          amount: 0.01,
          txSignature: txSig,
        }),
      ).rejects.toMatchObject({ name: "TipError", message: "Cannot tip your own comment", status: 400 });

      // 2. Self-tip by matching userId (even using a different wallet!) -> TipError
      await expect(
        confirmCommentTip({
          commentId: "cmt_tip_1",
          fromWallet: tipperWallet,
          fromUserId: "user_author",
          mint: "SOL",
          amount: 0.01,
          txSignature: txSig,
        }),
      ).rejects.toMatchObject({ name: "TipError", message: "Cannot tip your own comment", status: 400 });

      // 3. Stale blockTime (> 24 hours old) -> TipError
      const staleTime = Math.floor(Date.now() / 1000) - 25 * 3600;
      const getParsedSpy = vi
        .spyOn(Connection.prototype, "getParsedTransaction")
        .mockResolvedValueOnce({
          slot: 100,
          blockTime: staleTime,
          meta: { err: null, preBalances: [], postBalances: [] },
          transaction: { message: { accountKeys: [], instructions: [] }, signatures: [txSig] },
        } as never);

      await expect(
        confirmCommentTip({
          commentId: "cmt_tip_1",
          fromWallet: tipperWallet,
          fromUserId: "user_tipper",
          mint: "SOL",
          amount: 0.01,
          txSignature: txSig,
        }),
      ).rejects.toThrow(/24-hour window/);

      // 4. Historical tx within 24h but predating comment.createdAt - 60s -> TipError
      const predatingTime = Math.floor(commentCreatedAt.getTime() / 1000) - 300;
      getParsedSpy.mockResolvedValueOnce({
        slot: 101,
        blockTime: predatingTime,
        meta: { err: null, preBalances: [], postBalances: [] },
        transaction: { message: { accountKeys: [], instructions: [] }, signatures: [txSig] },
      } as never);

      await expect(
        confirmCommentTip({
          commentId: "cmt_tip_1",
          fromWallet: tipperWallet,
          fromUserId: "user_tipper",
          mint: "SOL",
          amount: 0.01,
          txSignature: txSig,
        }),
      ).rejects.toBeInstanceOf(TipError);
    });
  });

  // ── H-V4-14 ────────────────────────────────────────────────────────────────
  describe("H-V4-14: Percent-encoded private TopNews board block & third-party /headline/ allow", () => {
    it("blocks percent-encoded %61-rich-mans-news and allows third-party https://news.example.com/headline/123", async () => {
      const kp = nacl.sign.keyPair();

      // Percent-encoded and double-encoded private board URLs are unconditionally blocked
      for (const encodedPrivateUrl of [
        "https://topnews.network/%61-rich-mans-news/item/secret-1",
        "https://topnews.network/%2561-rich-mans-news/item/secret-2",
        "https://topnews.network:8443/%61-rich-mans-news/item/secret-3",
      ]) {
        expect(isPrivateTopNewsBoardTarget(encodedPrivateUrl)).toBe(true);
        const signedPrivate = makeSignedComment(kp, encodedPrivateUrl);
        await expect(
          ingestSignedComment(signedPrivate, { appId: "extension" }),
        ).rejects.toThrow(PermanentValidationError);
      }

      // Third-party URL with /headline/ path segment is NOT misclassified as a TopNews headline mirror
      const thirdPartyUrl = "https://news.example.com/headline/123";
      expect(isPrivateTopNewsBoardTarget(thirdPartyUrl)).toBe(false);
      expect(isTopNewsHeadlineTarget(thirdPartyUrl, "extension")).toBe(false);
      expect(isTopNewsHeadlineTarget("https://topnews.network/crypto/headline/123", "extension")).toBe(
        true,
      );

      const signedThirdParty = makeSignedComment(kp, thirdPartyUrl, "third_party_nonce_123456");
      mocks.prisma.protocolComment.findFirst.mockResolvedValueOnce(null);
      mocks.prisma.protocolApp.findUnique.mockResolvedValueOnce({
        id: "extension",
        name: "Extension",
      });
      mocks.prisma.protocolComment.create.mockResolvedValueOnce({ id: "cmt_news_123" });

      const ingested = await ingestSignedComment(signedThirdParty, { appId: "extension" });
      expect(ingested.id).toBe("cmt_news_123");
      expect(ingested.targetHash).toBe(signedThirdParty.target_hash);
    });
  });

  // ── H-V4-17 ────────────────────────────────────────────────────────────────
  describe("H-V4-17: mapVerifyFailure classifies unfinalized Solana transactions as not_confirmed (HTTP 202)", () => {
    it("returns code: 'not_confirmed' in verifyDomainMintUsdcPayment and HTTP 202 on POST /api/domains", async () => {
      const txSig = encodeBase58(new Uint8Array(64).fill(5));

      // Unfinalized Solana transaction -> getTransaction returns null
      mocks.solanaRpc.mockResolvedValue(null);

      const verification = await verifyDomainMintUsdcPayment({
        chain: "solana",
        txHash: txSig,
      });
      expect(verification.ok).toBe(false);
      if (!verification.ok) {
        expect(verification.code).toBe("not_confirmed");
        expect(verification.error).toContain("Solana transaction is not finalized yet");
      }

      // POST /api/domains maps code === "not_confirmed" to HTTP 202
      mocks.verifyBearerAccessToken.mockResolvedValueOnce({ userId: "did:privy:minter" });
      mocks.prisma.user.findUnique.mockResolvedValueOnce({
        id: "u_minter",
        privyDid: "did:privy:minter",
        walletAddress: Keypair.generate().publicKey.toBase58(),
        humanityTier: 1,
      });
      mocks.prisma.domain.findUnique.mockResolvedValue(null);
      mocks.prisma.prizePoolDonation.findFirst.mockResolvedValue(null);
      mocks.prisma.userWalletLedger.findUnique.mockResolvedValue(null);
      mocks.prisma.protocolRevenueEvent.findUnique.mockResolvedValue(null);

      const domainRes = await postDomains(
        new NextRequest("https://www.commentprotocol.com/api/domains", {
          method: "POST",
          headers: {
            Authorization: "Bearer privy_minter",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            hostname: "example.org",
            paymentSignature: txSig,
            paymentChain: "solana",
          }),
        }),
      );
      expect(domainRes.status).toBe(202);
      const domainJson = (await domainRes.json()) as { code: string; error: string };
      expect(domainJson.code).toBe("not_confirmed");
      expect(domainJson.error).toContain("Solana transaction is not finalized yet");
    });
  });

  // ── H-V4-20 ────────────────────────────────────────────────────────────────
  describe("H-V4-20: verifyEthUsdcDeposit rejects multi-sender ERC-4337 transfers to treasury", () => {
    it("rejects batched transfers from multiple distinct senders into the treasury", async () => {
      const txHash = "0x" + "cd".repeat(32);
      const treasury = "0x9b67fe40e2b4cec4922c7a9186fd3d621021e219";
      const senderA = "0x1111111111111111111111111111111111111111";
      const senderB = "0x2222222222222222222222222222222222222222";
      const usdcContract = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
      const transferTopic =
        "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
      const nowHex = `0x${Math.floor(Date.now() / 1000).toString(16)}`;

      mocks.jsonRpcPost
        .mockResolvedValueOnce("0x1") // eth_chainId
        .mockResolvedValueOnce({
          status: "0x1",
          removed: false,
          blockNumber: "0x100",
          from: "0x0000000071727de22e5e9d8baf0edac6f37da032", // ERC-4337 EntryPoint bundler
          logs: [
            {
              address: usdcContract,
              topics: [
                transferTopic,
                "0x" + "0".repeat(24) + senderA.slice(2),
                "0x" + "0".repeat(24) + treasury.slice(2),
              ],
              data: "0x" + (5_000_000).toString(16),
            },
            {
              address: usdcContract,
              topics: [
                transferTopic,
                "0x" + "0".repeat(24) + senderB.slice(2),
                "0x" + "0".repeat(24) + treasury.slice(2),
              ],
              data: "0x" + (5_000_000).toString(16),
            },
          ],
        })
        .mockResolvedValueOnce("0x120") // eth_blockNumber (32 confirmations)
        .mockResolvedValueOnce({ timestamp: nowHex }); // eth_getBlockByNumber

      const res = await verifyEthUsdcDeposit({
        txHash,
        expectedRecipientAddress: treasury,
        usdcContract,
        chainId: 1,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("mismatch");
        expect(res.error).toContain("Multi-sender");
      }
    });
  });

  // ── M-V4-36 ────────────────────────────────────────────────────────────────
  describe("M-V4-36: verifyReputationMerkleProof enforces exact proof depth against leafCount", () => {
    it("accepts exact ceil(log2(leafCount)) depth and rejects wrong proof depth or out-of-range leafIndex", async () => {
      expect(expectedMerkleDepth(1)).toBe(0);
      expect(expectedMerkleDepth(2)).toBe(1);
      expect(expectedMerkleDepth(4)).toBe(2);
      expect(expectedMerkleDepth(5)).toBe(3);

      const leaves = Array.from({ length: 4 }, (_, i) =>
        encodeReputationLeafV1({
          epochYyyymmdd: 20261228,
          wallet: Keypair.generate().publicKey.toBase58(),
          karma: BigInt(100 + i),
          reputationMicroUsdc: BigInt(1_000_000 * (i + 1)),
          commentCount: 5 + i,
          upvotesReceived: 10,
          downvotesReceived: 0,
          streakDays: 2,
          humanityVerified: true,
        }),
      );

      const leafHashes = leaves.map((leaf) => rfc6962LeafHash(Buffer.from(leaf)));
      const tree = buildRfc6962MerkleTree(leafHashes);
      const rootHex = tree.rootHex;
      const leaf0Hex = bytesToHex(leaves[0]);
      const validProofHex = getRfc6962MerkleProof(tree.layers, 0);
      expect(validProofHex).toHaveLength(2);

      // 1. Valid depth 2 for leafCount 4 -> passes
      const ok = await verifyReputationMerkleProof({
        leafHex: leaf0Hex,
        leafIndex: 0,
        leafCount: 4,
        merkleProof: validProofHex,
        expectedRootHex: rootHex,
      });
      expect(ok.valid).toBe(true);

      // 2. Same depth-2 proof claimed against leafCount 5 (expects depth 3) -> rejected
      const wrongCount = await verifyReputationMerkleProof({
        leafHex: leaf0Hex,
        leafIndex: 0,
        leafCount: 5,
        merkleProof: validProofHex,
        expectedRootHex: rootHex,
      });
      expect(wrongCount.valid).toBe(false);
      expect(wrongCount.reason).toContain("expected depth 3 for leafCount 5");

      // 3. Truncated depth-1 proof against leafCount 4 (expects depth 2) -> rejected
      const truncated = await verifyReputationMerkleProof({
        leafHex: leaf0Hex,
        leafIndex: 0,
        leafCount: 4,
        merkleProof: validProofHex.slice(0, 1),
        expectedRootHex: rootHex,
      });
      expect(truncated.valid).toBe(false);
      expect(truncated.reason).toContain("expected depth 2 for leafCount 4");

      // 4. Extra sibling (depth 3) against leafCount 4 (expects depth 2) -> rejected
      const padded = await verifyReputationMerkleProof({
        leafHex: leaf0Hex,
        leafIndex: 0,
        leafCount: 4,
        merkleProof: [...validProofHex, "00".repeat(32)],
        expectedRootHex: rootHex,
      });
      expect(padded.valid).toBe(false);
      expect(padded.reason).toContain("expected depth 2 for leafCount 4");

      // 5. Out-of-bounds leafIndex >= leafCount -> rejected
      const oob = await verifyReputationMerkleProof({
        leafHex: leaf0Hex,
        leafIndex: 4,
        leafCount: 4,
        merkleProof: validProofHex,
        expectedRootHex: rootHex,
      });
      expect(oob.valid).toBe(false);
      expect(oob.reason).toContain("out of bounds");
    });
  });
});
