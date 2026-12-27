import { generateKeyPairSync, sign as ed25519Sign } from "node:crypto";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactRpcError, redactRpcUrl } from "@/lib/protocol/rpc";
import {
  extractWritableAccountKeys,
  getPriorityFeeEstimate,
  MAX_PRIORITY_FEE_MICRO_LAMPORTS,
  prependPriorityFeeInstructions,
} from "@/lib/protocol/solana-priority-fee";
import {
  isWalletAgedOnChain,
  MIN_WALLET_AGE_MS,
} from "@/lib/protocol/wallet-aged-tier";
import {
  checkThreadGate,
  hasCollectionAssetViaDas,
} from "@/lib/protocol/thread-gate";
import { fetchActiveOnChainShareholders } from "@/lib/prize-pools/multisplitter-sync";

// Mock prisma & force-include ingestion for route / tip / thread-gate unit tests
const {
  mockProtocolThreadGateFindUnique,
  mockProtocolCommentFindUnique,
  mockProtocolCommentTipFindMany,
  mockGetAppPolicy,
  mockIngestForceIncludeTxSignature,
} = vi.hoisted(() => ({
  mockProtocolThreadGateFindUnique: vi.fn(),
  mockProtocolCommentFindUnique: vi.fn(),
  mockProtocolCommentTipFindMany: vi.fn(),
  mockGetAppPolicy: vi.fn(),
  mockIngestForceIncludeTxSignature: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    protocolThreadGate: {
      findUnique: mockProtocolThreadGateFindUnique,
      upsert: vi.fn(),
    },
    protocolComment: {
      findUnique: mockProtocolCommentFindUnique,
    },
    protocolCommentTip: {
      findMany: mockProtocolCommentTipFindMany,
    },
    user: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/protocol/app-policy", () => ({
  getAppPolicy: mockGetAppPolicy,
}));

vi.mock("@/lib/protocol/force-include", () => ({
  ingestForceIncludeTxSignature: mockIngestForceIncludeTxSignature,
}));

import { POST as heliusForceIncludeWebhookPOST } from "@/app/api/webhooks/helius/force-include/route";
import { prepareCommentTipTransaction } from "@/lib/protocol/tips";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function encodeUserShareStateAccount(params: {
  initialized: boolean;
  pool: PublicKey;
  user: PublicKey;
  shares: bigint;
}): Buffer {
  const buf = Buffer.alloc(130, 0);
  buf[8] = params.initialized ? 1 : 0;
  params.pool.toBuffer().copy(buf, 9);
  params.user.toBuffer().copy(buf, 41);
  buf.writeBigUInt64LE(params.shares, 73);
  return buf;
}

describe("Helius RPC Upgrades & Fallbacks", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...originalEnv };
  });

  describe("1. RPC URL & Error Redaction + Community Indexer /health", () => {
    it("redacts query strings, api-key params, hashes, and credentials from URLs and errors", () => {
      expect(
        redactRpcUrl("https://mainnet.helius-rpc.com/?api-key=secret-12345"),
      ).toBe("https://mainnet.helius-rpc.com");
      expect(
        redactRpcUrl(
          "https://user:pass@mainnet.helius-rpc.com/v0/rpc?api-key=secret#frag",
        ),
      ).toBe("https://mainnet.helius-rpc.com/v0/rpc");
      expect(redactRpcUrl("https://api.devnet.solana.com")).toBe(
        "https://api.devnet.solana.com",
      );

      const redactedErr = redactRpcError(
        new Error(
          "fetch failed for https://u:p@mainnet.helius-rpc.com/?api-key=topsecret999",
        ),
      );
      expect(redactedErr).not.toContain("topsecret999");
      expect(redactedErr).not.toContain("u:p@");
      expect(redactedErr).toContain("https://mainnet.helius-rpc.com/?[REDACTED]");
    });

    it("never exposes Helius ?api-key=... on indexer GET /health or GET /api/v1/stats", async () => {
      process.env.SOLANA_RPC_URL =
        "https://mainnet.helius-rpc.com/?api-key=super-secret-helius-key";

      // Dynamic ESM import of the standalone community indexer (guarded by isMainModule)
      const indexer = await import("../../../../indexer/src/index.mjs");
      const state = indexer.createEmptyState();

      const callIndexer = (urlPath: string) => {
        let statusCode = 0;
        let body = "";
        const res = {
          writeHead(code: number) {
            statusCode = code;
          },
          end(chunk?: string) {
            body += chunk ?? "";
          },
        };
        indexer.handleRequest(state, { method: "GET", url: urlPath }, res);
        return { statusCode, body, json: JSON.parse(body) };
      };

      const health = callIndexer("/health");
      expect(health.statusCode).toBe(200);
      expect(health.json.solanaRpc).toBe("https://mainnet.helius-rpc.com");
      expect(health.body).not.toContain("super-secret-helius-key");
      expect(health.body).not.toContain("api-key");

      const stats = callIndexer("/api/v1/stats");
      expect(stats.statusCode).toBe(200);
      expect(stats.json.solanaRpc).toBe("https://mainnet.helius-rpc.com");
      expect(stats.body).not.toContain("super-secret-helius-key");
    });
  });

  describe("2. Wallet-Age Check (Helius getTransactionsForAddress + Fallback)", () => {
    const testWallet = Keypair.generate().publicKey.toBase58();

    it("returns true via Helius getTransactionsForAddress (sortOrder: asc) for an aged wallet", async () => {
      const oldestBlockTime = Math.floor(
        (Date.now() - MIN_WALLET_AGE_MS - 86_400_000) / 1000,
      );
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const reqBody = JSON.parse(String(init?.body));
        expect(reqBody.method).toBe("getTransactionsForAddress");
        expect(reqBody.params).toEqual([
          testWallet,
          { sortOrder: "asc", limit: 1, transactionDetails: "signatures" },
        ]);
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            data: [{ signature: "5".repeat(88), blockTime: oldestBlockTime }],
            paginationToken: null,
          },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const aged = await isWalletAgedOnChain(
        testWallet,
        "https://mainnet.helius-rpc.com/?api-key=test",
      );
      expect(aged).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("returns false via Helius getTransactionsForAddress for a young wallet (<30d)", async () => {
      const recentBlockTime = Math.floor((Date.now() - 5 * 86_400_000) / 1000);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          makeJsonResponse({
            jsonrpc: "2.0",
            id: 1,
            result: {
              data: [{ signature: "4".repeat(88), blockTime: recentBlockTime }],
            },
          }),
        ),
      );

      const aged = await isWalletAgedOnChain(
        testWallet,
        "https://mainnet.helius-rpc.com/?api-key=test",
      );
      expect(aged).toBe(false);
    });

    it("falls back to paginated getSignaturesForAddress on non-Helius RPC (-32601)", async () => {
      const recentBlockTime = Math.floor((Date.now() - 2 * 86_400_000) / 1000);
      const oldBlockTime = Math.floor(
        (Date.now() - MIN_WALLET_AGE_MS - 3 * 86_400_000) / 1000,
      );

      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          makeJsonResponse({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32601, message: "Method not found" },
          }),
        ),
      );

      let sigCalls = 0;
      const getSigsSpy = vi
        .spyOn(Connection.prototype, "getSignaturesForAddress")
        .mockImplementation(async () => {
          sigCalls += 1;
          if (sigCalls === 1) {
            // Simulate a hyper-active veteran wallet with 1,000 recent txs on page 1
            return Array.from({ length: 1000 }, (_, i) => ({
              signature: `sig1_${i}`,
              slot: 300_000_000 - i,
              err: null,
              memo: null,
              blockTime: recentBlockTime,
            }));
          }
          // Page 2 has an older transaction (>30 days old)
          return [
            {
              signature: "sig2_old",
              slot: 250_000_000,
              err: null,
              memo: null,
              blockTime: oldBlockTime,
            },
          ];
        });

      const aged = await isWalletAgedOnChain(
        testWallet,
        "https://api.devnet.solana.com",
      );
      expect(aged).toBe(true);
      expect(getSigsSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("3. Dynamic Priority Fees (Safety Cap, Fallback & USDC Tip ATA)", () => {
    const payer = Keypair.generate().publicKey;
    const recipient = Keypair.generate().publicKey;

    it("enforces MAX_PRIORITY_FEE_MICRO_LAMPORTS safety cap on extreme estimates", async () => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const reqBody = JSON.parse(String(init?.body));
        expect(reqBody.method).toBe("getPriorityFeeEstimate");
        expect(reqBody.params[0].options).toEqual({
          priorityLevel: "Medium",
          recommended: true,
        });
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: { priorityFeeEstimate: 9_999_999 },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const fee = await getPriorityFeeEstimate({
        rpcUrl: "https://mainnet.helius-rpc.com/?api-key=test",
        accountKeys: [payer.toBase58(), recipient.toBase58()],
      });
      expect(fee).toBe(MAX_PRIORITY_FEE_MICRO_LAMPORTS);
    });

    it("falls back silently to null / no-op when RPC does not support getPriorityFeeEstimate", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          makeJsonResponse({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32601, message: "Method not found" },
          }),
        ),
      );

      const tx = new Transaction({ feePayer: payer }).add(
        SystemProgram.transfer({
          fromPubkey: payer,
          toPubkey: recipient,
          lamports: 1_000,
        }),
      );
      const res = await prependPriorityFeeInstructions(tx, {
        rpcUrl: "https://api.devnet.solana.com",
        computeUnitLimit: 100_000,
      });
      expect(res).toEqual({
        applied: false,
        microLamports: null,
        computeUnitLimit: null,
      });
      expect(tx.instructions).toHaveLength(1);
    });

    it("prepends ComputeBudget limit + price idempotently within client validator bounds", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          makeJsonResponse({
            jsonrpc: "2.0",
            id: 1,
            result: { priorityFeeEstimate: 12_345.2 },
          }),
        ),
      );

      const tx = new Transaction({ feePayer: payer }).add(
        SystemProgram.transfer({
          fromPubkey: payer,
          toPubkey: recipient,
          lamports: 1_000,
        }),
      );
      expect(extractWritableAccountKeys(tx)).toEqual([
        payer.toBase58(),
        recipient.toBase58(),
      ]);

      const first = await prependPriorityFeeInstructions(tx, {
        rpcUrl: "https://mainnet.helius-rpc.com/?api-key=test",
        computeUnitLimit: 100_000,
      });
      expect(first).toEqual({
        applied: true,
        microLamports: 12_346,
        computeUnitLimit: 100_000,
      });
      expect(tx.instructions).toHaveLength(3);
      expect(tx.instructions[0].programId.equals(ComputeBudgetProgram.programId)).toBe(true);
      expect(tx.instructions[1].programId.equals(ComputeBudgetProgram.programId)).toBe(true);

      // Calling a second time is strictly a no-op (never exceeds 2 ComputeBudget ixs)
      const second = await prependPriorityFeeInstructions(tx, {
        rpcUrl: "https://mainnet.helius-rpc.com/?api-key=test",
        computeUnitLimit: 100_000,
      });
      expect(second.applied).toBe(false);
      expect(tx.instructions).toHaveLength(3);
    });

    it("adds idempotent recipient USDC ATA instruction + priority fees in prepareCommentTipTransaction", async () => {
      process.env.SOLANA_RPC_URL = "https://mainnet.helius-rpc.com/?api-key=test";
      mockProtocolCommentFindUnique.mockResolvedValue({
        id: "cmt_1",
        appId: "topnews",
        authorWallet: recipient.toBase58(),
        app: { tippingEnabled: true, tipFeeBps: 0 },
      });
      mockProtocolCommentTipFindMany.mockResolvedValue([]);
      mockGetAppPolicy.mockResolvedValue({ treasuryWallet: null });

      const dummyBlockhash = Keypair.generate().publicKey.toBase58();
      vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
        blockhash: dummyBlockhash,
        lastValidBlockHeight: 999,
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const reqBody = JSON.parse(String(init?.body));
          expect(reqBody.method).toBe("getPriorityFeeEstimate");
          return makeJsonResponse({
            jsonrpc: "2.0",
            id: reqBody.id,
            result: { priorityFeeEstimate: 15_000 },
          });
        }),
      );

      const prepared = await prepareCommentTipTransaction({
        commentId: "cmt_1",
        fromWallet: payer.toBase58(),
        mint: "USDC",
        amount: 2.5,
      });

      const tx = Transaction.from(Buffer.from(prepared.transaction, "base64"));
      // Expect: [setComputeUnitLimit, setComputeUnitPrice, createATAIdempotent, splTransfer]
      expect(tx.instructions).toHaveLength(4);
      expect(tx.instructions[0].programId.equals(ComputeBudgetProgram.programId)).toBe(true);
      expect(tx.instructions[1].programId.equals(ComputeBudgetProgram.programId)).toBe(true);
      expect(tx.instructions[2].programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true);
      // CreateIdempotent discriminator byte is 1
      expect(tx.instructions[2].data[0]).toBe(1);
      expect(tx.instructions[3].programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
    });
  });

  describe("4. Real-Time Helius Force-Include Webhook (Auth & Idempotency)", () => {
    const validSigA = "2".repeat(88);
    const validSigB = "3".repeat(88);
    const failedSig = "4".repeat(88);

    it("fails closed with 503 when HELIUS_WEBHOOK_SECRET is unset", async () => {
      delete process.env.HELIUS_WEBHOOK_SECRET;
      const req = new Request("https://commentprotocol.com/api/webhooks/helius/force-include", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer anything",
        },
        body: JSON.stringify([{ signature: validSigA }]),
      });
      const res = await heliusForceIncludeWebhookPOST(req);
      expect(res.status).toBe(503);
      expect(mockIngestForceIncludeTxSignature).not.toHaveBeenCalled();
    });

    it("rejects missing or mismatched Bearer tokens with 401", async () => {
      process.env.HELIUS_WEBHOOK_SECRET = "whsec_super_secret_token";

      const noAuth = new Request("https://commentprotocol.com/api/webhooks/helius/force-include", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([{ signature: validSigA }]),
      });
      expect((await heliusForceIncludeWebhookPOST(noAuth)).status).toBe(401);

      const wrongAuth = new Request("https://commentprotocol.com/api/webhooks/helius/force-include", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer whsec_wrong_token",
        },
        body: JSON.stringify([{ signature: validSigA }]),
      });
      expect((await heliusForceIncludeWebhookPOST(wrongAuth)).status).toBe(401);
      expect(mockIngestForceIncludeTxSignature).not.toHaveBeenCalled();
    });

    it("deduplicates Enhanced & Raw signatures, skips failed txs, ingests idempotently, and redacts RPC errors", async () => {
      process.env.HELIUS_WEBHOOK_SECRET = "whsec_super_secret_token";

      mockIngestForceIncludeTxSignature.mockImplementation(async (sig: string) => {
        if (sig === validSigA) {
          return {
            ok: true,
            txSignature: sig,
            ingestedComments: ["cmt_abc"],
            ingestedVotes: [],
            skipped: 0,
            transientFailures: 0,
          };
        }
        throw new Error(
          "RPC error at https://mainnet.helius-rpc.com/?api-key=leaked-key-777",
        );
      });

      const payload = [
        // Enhanced format (valid)
        { signature: validSigA, transactionError: null },
        // Duplicate of validSigA in same batch — must be deduplicated
        { signature: validSigA, transactionError: null },
        // Failed Enhanced tx — must be skipped
        { signature: failedSig, transactionError: { InstructionError: [0, "Custom"] } },
        // Raw Helius webhook format (valid, will trigger redacted error)
        { transaction: { signatures: [validSigB] }, meta: { err: null } },
        // Failed Raw tx — must be skipped
        { transaction: { signatures: ["5".repeat(88)] }, meta: { err: { Custom: 1 } } },
      ];

      const makeReq = () =>
        new Request("https://commentprotocol.com/api/webhooks/helius/force-include", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer whsec_super_secret_token",
          },
          body: JSON.stringify(payload),
        });

      const res1 = await heliusForceIncludeWebhookPOST(makeReq());
      expect(res1.status).toBe(200);
      const body1 = await res1.json();
      expect(body1.ok).toBe(true);
      expect(body1.uniqueSignatures).toBe(2);
      expect(body1.processed).toBe(1);
      expect(body1.ingestedComments).toEqual(["cmt_abc"]);
      expect(body1.errors).toHaveLength(1);
      expect(body1.errors[0].signature).toBe(validSigB);
      expect(body1.errors[0].error).not.toContain("leaked-key-777");
      expect(body1.errors[0].error).toContain("?[REDACTED]");

      expect(mockIngestForceIncludeTxSignature).toHaveBeenCalledTimes(2);
      expect(mockIngestForceIncludeTxSignature).toHaveBeenCalledWith(validSigA, {
        commitment: "confirmed",
      });

      // Replaying the exact same webhook delivery remains idempotent (HTTP 200)
      const res2 = await heliusForceIncludeWebhookPOST(makeReq());
      expect(res2.status).toBe(200);
    });
  });

  describe("5. Thread Gates with Helius DAS searchAssets + SPL Fallback", () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const collectionMint = Keypair.generate().publicKey.toBase58();

    it("allows a wallet holding an unburnt collection NFT/cNFT via Helius DAS searchAssets when SPL balance is 0", async () => {
      process.env.SOLANA_RPC_URL = "https://mainnet.helius-rpc.com/?api-key=test";
      mockProtocolThreadGateFindUnique.mockResolvedValue({
        enabled: true,
        minHumanityTier: 0,
        minReputation: 0,
        requiredTokenMint: collectionMint,
        minTokenBalance: BigInt(1),
      });

      vi.spyOn(
        Connection.prototype,
        "getParsedTokenAccountsByOwner",
      ).mockResolvedValue({
        context: { slot: 1 },
        value: [],
      } as never);

      let sawSearchAssets = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const reqBody = JSON.parse(String(init?.body));
          if (reqBody.method === "searchAssets") {
            sawSearchAssets = true;
            expect(reqBody.params).toEqual({
              ownerAddress: wallet,
              grouping: ["collection", collectionMint],
              limit: 1,
            });
            return makeJsonResponse({
              jsonrpc: "2.0",
              id: reqBody.id,
              result: { items: [{ id: "cnft_1", burnt: false }], total: 1 },
            });
          }
          throw new Error(`Unexpected RPC method: ${reqBody.method}`);
        }),
      );

      const res = await checkThreadGate({
        appId: "topnews",
        targetHash: "a".repeat(64),
        authorWallet: wallet,
      });
      expect(res.allowed).toBe(true);
      expect(sawSearchAssets).toBe(true);
    });

    it("allows fungible SPL holders directly via getParsedTokenAccountsByOwner without requiring DAS", async () => {
      mockProtocolThreadGateFindUnique.mockResolvedValue({
        enabled: true,
        minHumanityTier: 0,
        minReputation: 0,
        requiredTokenMint: collectionMint,
        minTokenBalance: BigInt(500),
      });

      vi.spyOn(
        Connection.prototype,
        "getParsedTokenAccountsByOwner",
      ).mockResolvedValue({
        context: { slot: 1 },
        value: [
          {
            pubkey: Keypair.generate().publicKey,
            account: {
              data: {
                parsed: { info: { tokenAmount: { amount: "1000" } } },
              },
            },
          },
        ],
      } as never);

      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      const res = await checkThreadGate({
        appId: "topnews",
        targetHash: "b".repeat(64),
        authorWallet: wallet,
      });
      expect(res.allowed).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects burnt-only DAS assets and falls back cleanly when DAS is unavailable", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          makeJsonResponse({
            jsonrpc: "2.0",
            id: "thread-gate-das",
            result: { items: [{ id: "burnt_1", burnt: true }] },
          }),
        ),
      );
      expect(
        await hasCollectionAssetViaDas(
          wallet,
          collectionMint,
          1,
          "https://mainnet.helius-rpc.com/?api-key=test",
        ),
      ).toBe(false);

      // Standard RPC without DAS returns -32601 -> returns null cleanly
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          makeJsonResponse({
            jsonrpc: "2.0",
            id: "thread-gate-das",
            error: { code: -32601, message: "Method not found" },
          }),
        ),
      );
      expect(
        await hasCollectionAssetViaDas(
          wallet,
          collectionMint,
          1,
          "https://api.devnet.solana.com",
        ),
      ).toBeNull();
    });
  });

  describe("6. Multi-Splitter Sync (getProgramAccountsV2 Pagination + Fallback)", () => {
    const programId = Keypair.generate().publicKey;
    const poolPda = Keypair.generate().publicKey;
    const user1 = Keypair.generate().publicKey;
    const user2 = Keypair.generate().publicKey;
    const userZero = Keypair.generate().publicKey;
    const userUninit = Keypair.generate().publicKey;

    it("paginates Helius getProgramAccountsV2 across multiple cursor pages without calling standard getProgramAccounts", async () => {
      const page1Acct = encodeUserShareStateAccount({
        initialized: true,
        pool: poolPda,
        user: user1,
        shares: BigInt(10),
      });
      const zeroAcct = encodeUserShareStateAccount({
        initialized: true,
        pool: poolPda,
        user: userZero,
        shares: BigInt(0),
      });
      const page2Acct = encodeUserShareStateAccount({
        initialized: true,
        pool: poolPda,
        user: user2,
        shares: BigInt(25),
      });
      const uninitAcct = encodeUserShareStateAccount({
        initialized: false,
        pool: poolPda,
        user: userUninit,
        shares: BigInt(99),
      });

      const seenRequests: Array<{ method: string; params: unknown[] }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const reqBody = JSON.parse(String(init?.body));
          seenRequests.push({ method: reqBody.method, params: reqBody.params });
          const cfg = reqBody.params[1] as Record<string, unknown>;
          if (!cfg.paginationKey) {
            return makeJsonResponse({
              jsonrpc: "2.0",
              id: reqBody.id,
              result: {
                accounts: [
                  { pubkey: "acct1", account: { data: [page1Acct.toString("base64"), "base64"] } },
                  { pubkey: "acctZero", account: { data: [zeroAcct.toString("base64"), "base64"] } },
                ],
                paginationKey: "cursor_page_2",
              },
            });
          }
          expect(cfg.paginationKey).toBe("cursor_page_2");
          return makeJsonResponse({
            jsonrpc: "2.0",
            id: reqBody.id,
            result: {
              accounts: [
                { pubkey: "acct2", account: { data: [page2Acct.toString("base64"), "base64"] } },
                { pubkey: "acctUninit", account: { data: [uninitAcct.toString("base64"), "base64"] } },
              ],
              paginationKey: null,
            },
          });
        }),
      );

      const getProgramAccountsSpy = vi.fn();
      const fakeConnection = {
        rpcEndpoint: "https://mainnet.helius-rpc.com/?api-key=test",
        getProgramAccounts: getProgramAccountsSpy,
      } as unknown as import("@solana/web3.js").Connection;

      const shareholders = await fetchActiveOnChainShareholders(
        fakeConnection,
        programId,
        poolPda,
      );

      expect(seenRequests).toHaveLength(2);
      expect(seenRequests[0].method).toBe("getProgramAccountsV2");
      expect(seenRequests[0].params[0]).toBe(programId.toBase58());
      expect(seenRequests[0].params[1]).toEqual({
        encoding: "base64",
        limit: 1000,
        filters: [
          { dataSize: 130 },
          { memcmp: { offset: 9, bytes: poolPda.toBase58() } },
        ],
      });
      expect(getProgramAccountsSpy).not.toHaveBeenCalled();
      expect(shareholders.size).toBe(2);
      expect(shareholders.get(user1.toBase58())).toBe(BigInt(10));
      expect(shareholders.get(user2.toBase58())).toBe(BigInt(25));
    });

    it("falls back to connection.getProgramAccounts when getProgramAccountsV2 is unsupported", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          makeJsonResponse({
            jsonrpc: "2.0",
            id: "gpa-v2-0",
            error: { code: -32601, message: "Method not found" },
          }),
        ),
      );

      const acctBuf = encodeUserShareStateAccount({
        initialized: true,
        pool: poolPda,
        user: user1,
        shares: BigInt(7),
      });
      const getProgramAccountsSpy = vi.fn(async () => [
        { pubkey: Keypair.generate().publicKey, account: { data: acctBuf } },
      ]);
      const fakeConnection = {
        rpcEndpoint: "https://api.devnet.solana.com",
        getProgramAccounts: getProgramAccountsSpy,
      } as unknown as import("@solana/web3.js").Connection;

      const shareholders = await fetchActiveOnChainShareholders(
        fakeConnection,
        programId,
        poolPda,
      );

      expect(getProgramAccountsSpy).toHaveBeenCalledTimes(1);
      expect(shareholders.size).toBe(1);
      expect(shareholders.get(user1.toBase58())).toBe(BigInt(7));
    });
  });

  describe("7. Community Indexer Backfill (Helius getTransactionsForAddress + Fallback)", () => {
    it("ingests full transactions via getTransactionsForAddress (sortOrder: asc) with zero getTransaction calls and falls back cleanly", async () => {
      const indexer = await import("../../../../indexer/src/index.mjs");
      const cryptoMod = await import("../../../../indexer/src/crypto.mjs");

      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const spki = publicKey.export({ format: "der", type: "spki" });
      const author = cryptoMod.base58Encode(spki.subarray(spki.length - 32));
      const targetHash = cryptoMod.sha256Hex("url:https://example.com/helius-test");
      const unsigned = {
        protocol: "comment-protocol",
        schema: "comment.v1",
        author,
        target: { type: "url", id: "https://example.com/helius-test" },
        target_hash: targetHash,
        parent: null,
        body: "Hello from Helius full-tx backfill!",
        body_format: "plain_text",
        created_at: "2026-12-27T12:00:00Z",
        nonce: "nonce-helius-1",
        client: "test-suite",
      };
      const canonicalMsg = [
        "COMMENT_PROTOCOL_COMMENT_V1",
        unsigned.schema,
        unsigned.author,
        unsigned.target_hash,
        "",
        cryptoMod.sha256Hex(unsigned.body),
        unsigned.created_at,
        unsigned.nonce,
        unsigned.client,
      ].join("\n");
      const signature = cryptoMod.base58Encode(
        ed25519Sign(null, Buffer.from(canonicalMsg, "utf8"), privateKey),
      );
      const signedComment = { ...unsigned, signature };
      const commentId = cryptoMod.computeContentAddressedCommentId(signedComment);
      const arTxId = "A".repeat(43);
      const memoJson = JSON.stringify({
        p: "comment-protocol",
        v: 1,
        t: "fc",
        app: "topnews",
        id: commentId,
        ar: arTxId,
      });

      const txSig = "6".repeat(88);
      const fullTx = {
        slot: 312_345_678,
        meta: { err: null },
        transaction: {
          signatures: [txSig],
          message: {
            accountKeys: [{ pubkey: author, signer: true, writable: true }],
            instructions: [
              {
                programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
                parsed: memoJson,
              },
            ],
          },
        },
      };

      const fakeFetcher = vi.fn(async () => ({
        data: signedComment,
        daSource: "arweave",
      }));

      type IndexerState = {
        comments: Record<string, { body?: string }>;
        cursors: Record<string, string>;
        lastSlots: Record<string, number>;
      };

      // A) Helius getTransactionsForAddress path (zero getTransaction calls)
      const heliusState = indexer.createEmptyState() as unknown as IndexerState;
      const heliusCalls: string[] = [];
      const heliusRpcFn = vi.fn(async (method: string, params: unknown[]) => {
        heliusCalls.push(method);
        if (method === "getTransactionsForAddress") {
          expect(params[1]).toMatchObject({
            sortOrder: "asc",
            transactionDetails: "full",
            encoding: "jsonParsed",
          });
          return { data: [fullTx], paginationToken: null };
        }
        throw new Error(`Unexpected RPC call in Helius mode: ${method}`);
      });

      const watchAddr = "4gABtW8PD8chWvGgW32KxHMPF3L4rv2qqSRUFY96XSet";
      const resHelius = await indexer.syncAddress(heliusState, watchAddr, {
        rpcFn: heliusRpcFn,
        fetcher: fakeFetcher,
      });
      expect(resHelius).toEqual({ dirty: true, mode: "helius_gta" });
      expect(heliusCalls).toEqual(["getTransactionsForAddress"]);
      expect(heliusState.comments[commentId]?.body).toBe(unsigned.body);
      expect(heliusState.cursors[watchAddr]).toBe(txSig);
      expect(heliusState.lastSlots[watchAddr]).toBe(312_345_678);

      // B) Standard RPC fallback path when getTransactionsForAddress returns -32601
      const fallbackState = indexer.createEmptyState() as unknown as IndexerState;
      const fallbackCalls: string[] = [];
      const fallbackRpcFn = vi.fn(async (method: string) => {
        fallbackCalls.push(method);
        if (method === "getTransactionsForAddress") {
          const err = new Error("Solana RPC error: Method not found") as Error & {
            rpcCode?: number;
          };
          err.rpcCode = -32601;
          throw err;
        }
        if (method === "getSignaturesForAddress") {
          return [{ signature: txSig, slot: 312_345_678, err: null }];
        }
        if (method === "getTransaction") {
          return fullTx;
        }
        throw new Error(`Unexpected fallback RPC call: ${method}`);
      });

      const resFallback = await indexer.syncAddress(fallbackState, watchAddr, {
        rpcFn: fallbackRpcFn,
        fetcher: fakeFetcher,
      });
      expect(resFallback).toEqual({ dirty: true, mode: "standard_rpc" });
      expect(fallbackCalls).toEqual([
        "getTransactionsForAddress",
        "getSignaturesForAddress",
        "getTransaction",
      ]);
      expect(fallbackState.comments[commentId]?.body).toBe(unsigned.body);
      expect(fallbackState.cursors[watchAddr]).toBe(txSig);
      expect(fallbackState.lastSlots[watchAddr]).toBe(312_345_678);
    });
  });
});
