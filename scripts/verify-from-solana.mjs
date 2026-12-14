#!/usr/bin/env node
/**
 * Independent Comment Protocol Verifier & Rebuilder (Zero Postgres / Zero API)
 *
 * Reconstructs and cryptographically verifies Comment Protocol batches directly
 * from Solana SPL Memo v2 transactions + public IPFS gateways:
 *   Solana Memo -> manifestCid -> IPFS batch manifest -> leaf.cid -> IPFS signed comment JSON
 *
 * Verifies:
 *   1. RFC-6962 domain-separated Merkle tree root matches the on-chain Solana Memo root (`r`)
 *   2. Every leaf's `sha256(cid) === cidHash`
 *   3. Every fetched CanonicalCommentV1 passes Ed25519 signature verification (`tweetnacl`)
 *      and matches the leaf's `author` and `targetHash`
 *
 * Usage:
 *   node scripts/verify-from-solana.mjs --self-test
 *   node scripts/verify-from-solana.mjs --tx <solanaTxSignature> [--rpc https://api.mainnet-beta.solana.com]
 *   node scripts/verify-from-solana.mjs --wallet <committerPubkey> [--limit 5] [--rpc ...]
 *   node scripts/verify-from-solana.mjs --manifest <ipfsManifestCid> [--expected-root <hex>]
 */

import { createHash, timingSafeEqual } from "node:crypto";
import bs58 from "bs58";
import nacl from "tweetnacl";

const SOLANA_MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_COMMENT_V1";
const LEAF_DOMAIN_PREFIX = Buffer.from([0x00]);
const NODE_DOMAIN_PREFIX = Buffer.from([0x01]);
const VALID_GATEWAY_CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,})$/;

const IPFS_GATEWAYS = [
  (cid) => `https://gateway.pinata.cloud/ipfs/${cid}`,
  (cid) => `https://ipfs.io/ipfs/${cid}`,
  (cid) => `https://dweb.link/ipfs/${cid}`,
];

function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function isSyntheticCid(cid) {
  return (
    typeof cid === "string" &&
    cid.startsWith("bafy") &&
    cid.length >= 60 &&
    /^bafy[a-f0-9]+$/.test(cid)
  );
}

function leafHashForComment(meta) {
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(JSON.stringify(meta), "utf8")
    .digest();
}

function hashPair(left, right) {
  return createHash("sha256")
    .update(NODE_DOMAIN_PREFIX)
    .update(left)
    .update(right)
    .digest();
}

function buildMerkleRoot(leafBuffers) {
  if (leafBuffers.length === 0) {
    throw new Error("Cannot build Merkle tree with zero leaves");
  }
  let layer = leafBuffers.map((b) => Buffer.from(b));
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i];
      const right = i + 1 < layer.length ? layer[i + 1] : layer[i];
      next.push(hashPair(left, right));
    }
    layer = next;
  }
  return layer[0];
}

function buildSignatureMessage(comment) {
  const parent = comment.parent ?? "";
  const bodyHash = sha256Hex(comment.body);
  return [
    SIGNATURE_DOMAIN,
    comment.schema,
    comment.author,
    comment.target_hash,
    parent,
    bodyHash,
    comment.created_at,
    comment.nonce,
    comment.client,
  ].join("\n");
}

function verifyCommentSignature(comment) {
  try {
    const message = new TextEncoder().encode(buildSignatureMessage(comment));
    const signature = bs58.decode(comment.signature);
    const publicKey = bs58.decode(comment.author);
    return nacl.sign.detached.verify(message, signature, publicKey);
  } catch {
    return false;
  }
}

async function solanaRpc(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Solana RPC HTTP ${res.status}`);
  }
  const data = await res.json();
  if (data.error) {
    throw new Error(`Solana RPC error: ${JSON.stringify(data.error)}`);
  }
  return data.result;
}

function extractProtocolMemosFromTx(tx) {
  const memos = [];
  const instructions = tx?.transaction?.message?.instructions ?? [];
  for (const ix of instructions) {
    if (ix?.programId === SOLANA_MEMO_PROGRAM_ID || ix?.program === "spl-memo") {
      const raw = typeof ix.parsed === "string" ? ix.parsed : null;
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.p === "comment-protocol" && parsed.r && parsed.m) {
          memos.push(parsed);
        }
      } catch {
        /* ignore non-JSON memos */
      }
    }
  }
  return memos;
}

async function fetchIpfsJson(cid, customFetcher) {
  if (customFetcher) {
    return customFetcher(cid);
  }
  if (isSyntheticCid(cid) || !VALID_GATEWAY_CID_RE.test(cid)) {
    throw new Error(`CID ${cid} is synthetic or invalid for public IPFS gateways`);
  }
  let lastErr = "no gateways succeeded";
  for (const urlFor of IPFS_GATEWAYS) {
    try {
      const res = await fetch(urlFor(cid), {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status} from ${urlFor(cid)}`;
        continue;
      }
      return await res.json();
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(`Failed to fetch IPFS CID ${cid}: ${lastErr}`);
}

/**
 * Verifies a batch manifest + fetches and verifies every comment by `leaf.cid`
 * with zero reliance on any centralized database or API.
 */
async function verifyManifest(manifest, expectedRootHex, fetchJson) {
  if (!manifest || !Array.isArray(manifest.leaves) || manifest.leaves.length === 0) {
    throw new Error("Manifest has no leaves");
  }
  const appId = manifest.appId;
  const leafBuffers = [];
  for (let i = 0; i < manifest.leaves.length; i++) {
    const leaf = manifest.leaves[i];
    const computedLeaf = leafHashForComment({
      id: leaf.commentId,
      appId,
      targetHash: leaf.targetHash,
      cidHash: leaf.cidHash,
      author: leaf.author,
    });
    const computedHex = computedLeaf.toString("hex");
    if (leaf.leafHash && leaf.leafHash !== computedHex) {
      throw new Error(
        `Leaf #${i} hash mismatch: manifest=${leaf.leafHash} computed=${computedHex}`,
      );
    }
    leafBuffers.push(computedLeaf);
  }

  const rootHex = buildMerkleRoot(leafBuffers).toString("hex");
  if (manifest.merkleRoot && manifest.merkleRoot !== rootHex) {
    throw new Error(
      `Manifest Merkle root mismatch: manifest=${manifest.merkleRoot} computed=${rootHex}`,
    );
  }
  if (expectedRootHex) {
    const a = Buffer.from(rootHex, "hex");
    const b = Buffer.from(expectedRootHex, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new Error(
        `On-chain Merkle root mismatch: expected=${expectedRootHex} computed=${rootHex}`,
      );
    }
  }

  const verifiedComments = [];
  const missingCids = [];
  for (const leaf of manifest.leaves) {
    if (!leaf.cid) {
      missingCids.push(leaf.commentId);
      continue;
    }
    const computedCidHash = sha256Hex(leaf.cid);
    if (computedCidHash !== leaf.cidHash) {
      throw new Error(
        `CID hash mismatch for comment ${leaf.commentId}: sha256(${leaf.cid})=${computedCidHash} != ${leaf.cidHash}`,
      );
    }
    const commentObj = await fetchJson(leaf.cid);
    if (!verifyCommentSignature(commentObj)) {
      throw new Error(`Invalid Ed25519 signature on IPFS comment ${leaf.commentId} (${leaf.cid})`);
    }
    if (commentObj.author !== leaf.author) {
      throw new Error(`Author mismatch on ${leaf.commentId}: ${commentObj.author} != ${leaf.author}`);
    }
    if (commentObj.target_hash !== leaf.targetHash) {
      throw new Error(
        `Target hash mismatch on ${leaf.commentId}: ${commentObj.target_hash} != ${leaf.targetHash}`,
      );
    }
    verifiedComments.push({
      commentId: leaf.commentId,
      cid: leaf.cid,
      author: commentObj.author,
      target: commentObj.target,
      parent: commentObj.parent,
      created_at: commentObj.created_at,
      body: commentObj.body,
    });
  }

  return {
    appId,
    merkleRoot: rootHex,
    leafCount: manifest.leaves.length,
    verifiedCount: verifiedComments.length,
    missingCidCount: missingCids.length,
    comments: verifiedComments,
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function runSelfTest() {
  const store = new Map();
  const appId = "commentprotocol";
  const leaves = [];
  const leafBuffers = [];

  for (let i = 0; i < 3; i++) {
    const kp = nacl.sign.keyPair();
    const author = bs58.encode(kp.publicKey);
    const targetUrl = `https://example.com/post/${i + 1}`;
    const target_hash = sha256Hex(`url:${targetUrl}`);
    const unsigned = {
      protocol: "comment-protocol",
      schema: "comment.v1",
      author,
      target: { type: "url", id: targetUrl },
      target_hash,
      parent: null,
      body: `Independent verification test comment #${i + 1}`,
      body_format: "plain_text",
      created_at: new Date(1765700000000 + i * 1000).toISOString(),
      nonce: `nonce-${i + 1}`,
      client: "verify-self-test",
    };
    const msgBytes = new TextEncoder().encode(buildSignatureMessage(unsigned));
    const sig = bs58.encode(nacl.sign.detached(msgBytes, kp.secretKey));
    const signed = { ...unsigned, signature: sig };

    const cid = `QmTestComment${String(i + 1).padStart(33, "A")}`;
    const cidHash = sha256Hex(cid);
    const commentId = `cmt_${i + 1}`;
    store.set(cid, signed);

    const leafBuf = leafHashForComment({
      id: commentId,
      appId,
      targetHash: target_hash,
      cidHash,
      author,
    });
    leafBuffers.push(leafBuf);
    leaves.push({
      leafIndex: i,
      leafHash: leafBuf.toString("hex"),
      commentId,
      cid,
      ipfsUri: `ipfs://${cid}`,
      cidHash,
      targetHash: target_hash,
      targetType: "url",
      parentId: null,
      author,
      createdAt: unsigned.created_at,
    });
  }

  const expectedRoot = buildMerkleRoot(leafBuffers).toString("hex");
  const manifest = {
    version: 1,
    schema: "comment-protocol-batch-manifest.v1",
    anchor: "solana-memo-v2",
    appId,
    onChainBatchId: "123456789",
    merkleRoot: expectedRoot,
    leafCount: leaves.length,
    leaves,
  };

  // 1. Happy path: reconstruct and verify all 3 comments from manifest + IPFS store alone
  const res = await verifyManifest(manifest, expectedRoot, async (cid) => store.get(cid));
  assert(res.verifiedCount === 3, "expected 3 verified comments");
  assert(res.missingCidCount === 0, "expected 0 missing CIDs");
  assert(res.merkleRoot === expectedRoot, "expected matching Merkle root");

  // 2. Tamper test: altered comment body must fail Ed25519 signature check
  const tamperedStore = new Map(store);
  const origFirst = store.get(leaves[0].cid);
  tamperedStore.set(leaves[0].cid, { ...origFirst, body: "TAMPERED BODY" });
  let tamperedBodyCaught = false;
  try {
    await verifyManifest(manifest, expectedRoot, async (cid) => tamperedStore.get(cid));
  } catch {
    tamperedBodyCaught = true;
  }
  assert(tamperedBodyCaught, "tampered comment body must be rejected");

  // 3. Tamper test: wrong on-chain Merkle root must fail
  let wrongRootCaught = false;
  try {
    await verifyManifest(manifest, "0".repeat(64), async (cid) => store.get(cid));
  } catch {
    wrongRootCaught = true;
  }
  assert(wrongRootCaught, "mismatched on-chain Merkle root must be rejected");

  // 4. Tamper test: swapped CID not matching cidHash must fail
  const swappedManifest = {
    ...manifest,
    leaves: manifest.leaves.map((l, idx) =>
      idx === 0 ? { ...l, cid: leaves[1].cid } : l,
    ),
  };
  let swappedCidCaught = false;
  try {
    await verifyManifest(swappedManifest, expectedRoot, async (cid) => store.get(cid));
  } catch {
    swappedCidCaught = true;
  }
  assert(swappedCidCaught, "swapped CID must fail cidHash check");

  console.log(
    JSON.stringify(
      {
        ok: true,
        selfTest: "passed",
        verifiedComments: res.verifiedCount,
        merkleRoot: res.merkleRoot,
        tamperChecks: {
          tamperedBodyRejected: tamperedBodyCaught,
          wrongRootRejected: wrongRootCaught,
          swappedCidRejected: swappedCidCaught,
        },
      },
      null,
      2,
    ),
  );
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--self-test") args.selfTest = true;
    else if (token === "--tx") args.tx = argv[++i];
    else if (token === "--wallet") args.wallet = argv[++i];
    else if (token === "--manifest") args.manifest = argv[++i];
    else if (token === "--expected-root") args.expectedRoot = argv[++i];
    else if (token === "--rpc") args.rpc = argv[++i];
    else if (token === "--limit") args.limit = Number(argv[++i]);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) {
    await runSelfTest();
    return;
  }

  const rpcUrl =
    args.rpc ||
    process.env.SOLANA_RPC_URL?.trim() ||
    "https://api.mainnet-beta.solana.com";

  if (args.manifest) {
    const manifest = await fetchIpfsJson(args.manifest);
    const result = await verifyManifest(manifest, args.expectedRoot, fetchIpfsJson);
    console.log(JSON.stringify({ ok: true, manifestCid: args.manifest, ...result }, null, 2));
    return;
  }

  const txSigs = [];
  if (args.tx) {
    txSigs.push(args.tx);
  } else if (args.wallet) {
    const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.min(args.limit, 50) : 10;
    const sigs = await solanaRpc(rpcUrl, "getSignaturesForAddress", [
      args.wallet,
      { limit },
    ]);
    for (const s of sigs ?? []) {
      if (!s.err && s.signature) txSigs.push(s.signature);
    }
  } else {
    console.error(
      "Usage:\n" +
        "  node scripts/verify-from-solana.mjs --self-test\n" +
        "  node scripts/verify-from-solana.mjs --tx <solanaTxSignature> [--rpc <url>]\n" +
        "  node scripts/verify-from-solana.mjs --wallet <committerWallet> [--limit 10] [--rpc <url>]\n" +
        "  node scripts/verify-from-solana.mjs --manifest <ipfsManifestCid> [--expected-root <hex>]",
    );
    process.exit(1);
  }

  const verifiedBatches = [];
  for (const sig of txSigs) {
    const tx = await solanaRpc(rpcUrl, "getTransaction", [
      sig,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 },
    ]);
    const memos = extractProtocolMemosFromTx(tx);
    for (const memo of memos) {
      const manifest = await fetchIpfsJson(memo.m);
      const result = await verifyManifest(manifest, memo.r, fetchIpfsJson);
      verifiedBatches.push({
        txSignature: sig,
        blockTime: tx?.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
        manifestCid: memo.m,
        ...result,
      });
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        rpcUrl,
        scannedTransactions: txSigs.length,
        verifiedBatches: verifiedBatches.length,
        batches: verifiedBatches,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error("Verification failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
