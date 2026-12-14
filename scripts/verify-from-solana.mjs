#!/usr/bin/env node
/**
 * Independent Comment Protocol Verifier & Rebuilder (Zero Postgres / Zero API)
 *
 * Reconstructs and cryptographically verifies Comment Protocol batches, signed
 * action bundles (votes, author deletes, moderation labels), and daily Top-30
 * tally receipts directly from Solana SPL Memo v2 + public IPFS gateways.
 *
 * Verifies:
 *   1. Comment batches (`comment-protocol-batch-manifest.v1`): RFC-6962 Merkle root,
 *      `sha256(cid) === cidHash`, and Ed25519 comment signatures (`comment.v1`).
 *   2. Action batches (`comment-protocol-action-batch.v1`): RFC-6962 Merkle root and
 *      Ed25519 signatures for `vote.v1`, `delete.v1`, and `moderation.v1`.
 *   3. Daily tally receipts (`comment-protocol-tally-receipt.v1`): recomputes
 *      `dailyVoteRoot` over referenced comment + action batch roots, deduplicates
 *      `unique(voter, comment_id)` (rejecting self-votes & tombstones), and asserts
 *      the claimed Top-30 ranking matches the deterministic tally byte-for-byte.
 *
 * Usage:
 *   node scripts/verify-from-solana.mjs --self-test
 *   node scripts/verify-from-solana.mjs --tx <solanaTxSignature> [--rpc https://api.mainnet-beta.solana.com]
 *   node scripts/verify-from-solana.mjs --wallet <committerPubkey> [--limit 5] [--rpc ...]
 *   node scripts/verify-from-solana.mjs --manifest <ipfsManifestCid> [--expected-root <hex>]
 *   node scripts/verify-from-solana.mjs --actions <ipfsActionBundleCid> [--expected-root <hex>]
 *   node scripts/verify-from-solana.mjs --tally <ipfsTallyReceiptCid> [--expected-vote-root <hex>]
 */

import { createHash, timingSafeEqual } from "node:crypto";
import bs58 from "bs58";
import nacl from "tweetnacl";

const SOLANA_MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const COMMENT_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_COMMENT_V1";
const VOTE_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_VOTE_V1";
const DELETE_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_DELETE_V1";
const MODERATION_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_MODERATION_V1";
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

function sortKeysDeep(value) {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) return value.map(sortKeysDeep);
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = sortKeysDeep(value[k]);
    }
    return out;
  }
  return value;
}

function canonicalJson(obj) {
  return JSON.stringify(sortKeysDeep(obj));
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

function leafHashForAction(action) {
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(canonicalJson(action), "utf8")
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

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const SINGLE_LINE_CTRL_RE = /[\r\n\0]/;

function assertSingleLine(name, value) {
  if (typeof value !== "string" || SINGLE_LINE_CTRL_RE.test(value)) {
    throw new Error(`Invalid control character in signed field: ${name}`);
  }
}

function timingSafeHexEqual(aHex, bHex) {
  if (typeof aHex !== "string" || typeof bHex !== "string") return false;
  if (!HEX_64_RE.test(aHex) || !HEX_64_RE.test(bHex)) return false;
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

function verifyEd25519(messageStr, signatureB58, pubkeyB58) {
  try {
    const msg = new TextEncoder().encode(messageStr);
    const sig = bs58.decode(signatureB58);
    const pub = bs58.decode(pubkeyB58);
    return sig.length === 64 && pub.length === 32 && nacl.sign.detached.verify(msg, sig, pub);
  } catch {
    return false;
  }
}

function buildCommentSigMsg(comment) {
  assertSingleLine("schema", comment.schema);
  assertSingleLine("author", comment.author);
  assertSingleLine("target_hash", comment.target_hash);
  assertSingleLine("parent", comment.parent ?? "");
  assertSingleLine("created_at", comment.created_at);
  assertSingleLine("nonce", comment.nonce);
  assertSingleLine("client", comment.client);
  return [
    COMMENT_SIGNATURE_DOMAIN,
    comment.schema,
    comment.author,
    comment.target_hash,
    comment.parent ?? "",
    sha256Hex(comment.body),
    comment.created_at,
    comment.nonce,
    comment.client,
  ].join("\n");
}

function buildVoteSigMsg(vote) {
  assertSingleLine("schema", vote.schema);
  assertSingleLine("voter", vote.voter);
  assertSingleLine("comment_id", vote.comment_id);
  assertSingleLine("comment_cid_hash", vote.comment_cid_hash);
  assertSingleLine("created_at", vote.created_at);
  assertSingleLine("nonce", vote.nonce);
  assertSingleLine("client", vote.client);
  return [
    VOTE_SIGNATURE_DOMAIN,
    vote.schema,
    vote.voter,
    vote.comment_id,
    vote.comment_cid_hash,
    String(vote.value),
    vote.created_at,
    vote.nonce,
    vote.client,
  ].join("\n");
}

function buildDeleteSigMsg(del) {
  assertSingleLine("schema", del.schema);
  assertSingleLine("author", del.author);
  assertSingleLine("comment_id", del.comment_id);
  assertSingleLine("comment_cid_hash", del.comment_cid_hash);
  assertSingleLine("created_at", del.created_at);
  assertSingleLine("nonce", del.nonce);
  assertSingleLine("client", del.client);
  return [
    DELETE_SIGNATURE_DOMAIN,
    del.schema,
    del.author,
    del.comment_id,
    del.comment_cid_hash,
    del.created_at,
    del.nonce,
    del.client,
  ].join("\n");
}

function buildModerationSigMsg(mod) {
  assertSingleLine("schema", mod.schema);
  assertSingleLine("moderator", mod.moderator);
  assertSingleLine("comment_id", mod.comment_id);
  assertSingleLine("action", mod.action);
  assertSingleLine("note_hash", mod.note_hash);
  assertSingleLine("created_at", mod.created_at);
  assertSingleLine("nonce", mod.nonce);
  assertSingleLine("client", mod.client);
  return [
    MODERATION_SIGNATURE_DOMAIN,
    mod.schema,
    mod.moderator,
    mod.comment_id,
    mod.action,
    mod.note_hash,
    mod.created_at,
    mod.nonce,
    mod.client,
  ].join("\n");
}

function verifyCommentSignature(comment) {
  if (!comment || comment.protocol !== "comment-protocol" || comment.schema !== "comment.v1") {
    return false;
  }
  try {
    return verifyEd25519(buildCommentSigMsg(comment), comment.signature, comment.author);
  } catch {
    return false;
  }
}

function verifyActionSignature(action) {
  if (!action || typeof action !== "object" || action.protocol !== "comment-protocol") return false;
  try {
    if (action.schema === "vote.v1") {
      if (action.value !== 1 && action.value !== -1 && action.value !== 0) return false;
      return verifyEd25519(buildVoteSigMsg(action), action.signature, action.voter);
    }
    if (action.schema === "delete.v1") {
      return verifyEd25519(buildDeleteSigMsg(action), action.signature, action.author);
    }
    if (action.schema === "moderation.v1") {
      if (action.action !== "hide" && action.action !== "unhide" && action.action !== "warn") {
        return false;
      }
      return verifyEd25519(buildModerationSigMsg(action), action.signature, action.moderator);
    }
  } catch {
    return false;
  }
  return false;
}

async function solanaRpc(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Solana RPC HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(`Solana RPC error: ${JSON.stringify(data.error)}`);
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
        if (parsed && parsed.p === "comment-protocol" && parsed.m) {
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
  if (customFetcher) return customFetcher(cid);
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

async function verifyCommentManifest(manifest, expectedRootHex, fetchJson, opts = {}) {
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
      throw new Error(`Leaf #${i} hash mismatch: manifest=${leaf.leafHash} computed=${computedHex}`);
    }
    leafBuffers.push(computedLeaf);
  }

  const rootHex = buildMerkleRoot(leafBuffers).toString("hex");
  if (manifest.merkleRoot && manifest.merkleRoot !== rootHex) {
    throw new Error(`Manifest Merkle root mismatch: manifest=${manifest.merkleRoot} computed=${rootHex}`);
  }
  if (expectedRootHex && !timingSafeHexEqual(rootHex, expectedRootHex)) {
    throw new Error(`On-chain Merkle root mismatch: expected=${expectedRootHex} computed=${rootHex}`);
  }

  const verifiedComments = [];
  const missingCids = [];
  for (const leaf of manifest.leaves) {
    if (!leaf.cid) {
      if (opts.requireCids) {
        throw new Error(`Manifest leaf ${leaf.commentId} missing required IPFS cid`);
      }
      missingCids.push(leaf.commentId);
      continue;
    }
    const computedCidHash = sha256Hex(leaf.cid);
    if (computedCidHash !== leaf.cidHash) {
      throw new Error(`CID hash mismatch for comment ${leaf.commentId}`);
    }
    const commentObj = await fetchJson(leaf.cid);
    if (!verifyCommentSignature(commentObj)) {
      throw new Error(`Invalid Ed25519 signature on IPFS comment ${leaf.commentId}`);
    }
    if (commentObj.author !== leaf.author || commentObj.target_hash !== leaf.targetHash) {
      throw new Error(`Author or targetHash mismatch on ${leaf.commentId}`);
    }
    verifiedComments.push({
      commentId: leaf.commentId,
      cid: leaf.cid,
      cidHash: leaf.cidHash,
      author: commentObj.author,
      target: commentObj.target,
      targetHash: commentObj.target_hash,
      parent: commentObj.parent,
      created_at: commentObj.created_at,
      body: commentObj.body,
    });
  }

  return {
    kind: "comments",
    appId,
    merkleRoot: rootHex,
    leafCount: manifest.leaves.length,
    verifiedCount: verifiedComments.length,
    missingCidCount: missingCids.length,
    comments: verifiedComments,
  };
}

async function verifyActionBundle(bundle, expectedRootHex) {
  if (!bundle || !Array.isArray(bundle.leaves) || bundle.leaves.length === 0) {
    throw new Error("Action bundle has no leaves");
  }
  const leafBuffers = [];
  const verifiedActions = [];
  for (let i = 0; i < bundle.leaves.length; i++) {
    const entry = bundle.leaves[i];
    const action = entry.action;
    if (!verifyActionSignature(action)) {
      throw new Error(`Invalid Ed25519 signature on action leaf #${i} (${action?.schema})`);
    }
    const computedLeaf = leafHashForAction(action);
    const computedHex = computedLeaf.toString("hex");
    if (entry.leafHash && entry.leafHash !== computedHex) {
      throw new Error(`Action leaf #${i} hash mismatch: bundle=${entry.leafHash} computed=${computedHex}`);
    }
    leafBuffers.push(computedLeaf);
    verifiedActions.push(action);
  }

  const rootHex = buildMerkleRoot(leafBuffers).toString("hex");
  if (bundle.merkleRoot && bundle.merkleRoot !== rootHex) {
    throw new Error(`Action bundle Merkle root mismatch: bundle=${bundle.merkleRoot} computed=${rootHex}`);
  }
  if (expectedRootHex && !timingSafeHexEqual(rootHex, expectedRootHex)) {
    throw new Error(`On-chain action root mismatch: expected=${expectedRootHex} computed=${rootHex}`);
  }

  return {
    kind: "actions",
    appId: bundle.appId,
    merkleRoot: rootHex,
    actionCount: verifiedActions.length,
    actions: verifiedActions,
  };
}

/**
 * Deterministic Top-30 tally matching `getTopCommentersForPool` + Option 2A Rust ZK guest:
 * - Each non-deleted comment starts at score 1
 * - Signed votes deduplicated by `unique(voter, comment_id)` (latest created_at wins)
 * - Self-votes (`voter === comment.author`) and tombstoned comments are excluded
 * - Ranked by `(score DESC, commentCount DESC, wallet ASC)` (ASCII code-point order)
 */
function computeDeterministicTopN(comments, actions, topN = 30) {
  const commentById = new Map();
  for (const c of comments) {
    if (!commentById.has(c.commentId)) {
      commentById.set(c.commentId, c);
    }
  }

  const deletedIds = new Set();
  const latestVoteByKey = new Map();

  for (const act of actions) {
    if (act.schema === "delete.v1") {
      const target = commentById.get(act.comment_id);
      if (target && target.author === act.author && target.cidHash === act.comment_cid_hash) {
        deletedIds.add(act.comment_id);
      }
    } else if (act.schema === "vote.v1") {
      if (act.value !== 1 && act.value !== -1 && act.value !== 0) continue;
      const target = commentById.get(act.comment_id);
      if (!target) continue;
      if (target.cidHash !== act.comment_cid_hash) continue;
      if (act.voter === target.author) continue;
      const key = `${act.voter}:${act.comment_id}`;
      const prev = latestVoteByKey.get(key);
      const actTs = Date.parse(act.created_at);
      const prevTs = prev ? Date.parse(prev.created_at) : -Infinity;
      if (!Number.isFinite(actTs)) continue;
      if (
        !prev ||
        actTs > prevTs ||
        (actTs === prevTs && (act.nonce ?? "") > (prev.nonce ?? ""))
      ) {
        latestVoteByKey.set(key, act);
      }
    }
  }

  const scoreByComment = new Map();
  for (const c of commentById.values()) {
    if (!deletedIds.has(c.commentId)) scoreByComment.set(c.commentId, 1);
  }
  for (const vote of latestVoteByKey.values()) {
    if (!scoreByComment.has(vote.comment_id)) continue;
    scoreByComment.set(vote.comment_id, scoreByComment.get(vote.comment_id) + vote.value);
  }

  const byAuthor = new Map();
  for (const c of commentById.values()) {
    const sc = scoreByComment.get(c.commentId);
    if (sc === undefined || sc <= 0) continue;
    const cur = byAuthor.get(c.author) ?? { wallet: c.author, score: 0, commentCount: 0 };
    cur.score += sc;
    cur.commentCount += 1;
    byAuthor.set(c.author, cur);
  }

  return [...byAuthor.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.commentCount !== a.commentCount) return b.commentCount - a.commentCount;
      return a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0;
    })
    .slice(0, topN)
    .map((entry, idx) => ({ rank: idx + 1, ...entry }));
}

async function verifyTallyReceipt(receipt, expectedVoteRoot, fetchJson) {
  if (!receipt || receipt.schema !== "comment-protocol-tally-receipt.v1") {
    throw new Error("Invalid tally receipt schema");
  }
  const commentBatches = Array.isArray(receipt.commentBatches) ? receipt.commentBatches : [];
  const actionBatches = Array.isArray(receipt.actionBatches) ? receipt.actionBatches : [];

  const rootInputs = [
    ...commentBatches.map((b) => `c:${b.appId}:${b.merkleRoot}`),
    ...actionBatches.map((b) => `a:${b.appId}:${b.merkleRoot}`),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const computedDailyVoteRoot =
    rootInputs.length > 0
      ? buildMerkleRoot(
          rootInputs.map((entry) => Buffer.from(sha256Hex(`daily-root-leaf:${entry}`), "hex")),
        ).toString("hex")
      : sha256Hex(`empty-epoch:${receipt.epochDate}:${receipt.topicType}:${receipt.topicKey}`);

  if (receipt.dailyVoteRoot && receipt.dailyVoteRoot !== computedDailyVoteRoot) {
    throw new Error(`dailyVoteRoot mismatch: receipt=${receipt.dailyVoteRoot} computed=${computedDailyVoteRoot}`);
  }
  if (expectedVoteRoot && !timingSafeHexEqual(computedDailyVoteRoot, expectedVoteRoot)) {
    throw new Error(`On-chain dailyVoteRoot mismatch: expected=${expectedVoteRoot} computed=${computedDailyVoteRoot}`);
  }

  if (receipt.poolHash) {
    const expectedPoolHash = sha256Hex(`${receipt.topicType}:${receipt.topicKey}`);
    if (!timingSafeHexEqual(receipt.poolHash, expectedPoolHash)) {
      throw new Error(`poolHash mismatch: receipt=${receipt.poolHash} expected=${expectedPoolHash}`);
    }
  }

  const allComments = [];
  for (const cb of commentBatches) {
    const manifest = await fetchJson(cb.manifestCid);
    const verified = await verifyCommentManifest(manifest, cb.merkleRoot, fetchJson, {
      requireCids: true,
    });
    allComments.push(...verified.comments);
  }
  const allActions = [];
  for (const ab of actionBatches) {
    const bundle = await fetchJson(ab.bundleCid);
    const verified = await verifyActionBundle(bundle, ab.merkleRoot);
    allActions.push(...verified.actions);
  }

  const recomputedTop30 = computeDeterministicTopN(allComments, allActions, 30);
  const claimedTop30 = Array.isArray(receipt.top30) ? receipt.top30 : [];
  if (recomputedTop30.length !== claimedTop30.length) {
    throw new Error(
      `Top-30 count mismatch: claimed=${claimedTop30.length} recomputed=${recomputedTop30.length}`,
    );
  }
  for (let i = 0; i < recomputedTop30.length; i++) {
    const exp = recomputedTop30[i];
    const got = claimedTop30[i];
    if (got.wallet !== exp.wallet || got.score !== exp.score || got.rank !== exp.rank) {
      throw new Error(
        `Top-30 rank #${i + 1} mismatch: claimed=${JSON.stringify(got)} recomputed=${JSON.stringify(exp)}`,
      );
    }
  }

  return {
    kind: "tally",
    epochDate: receipt.epochDate,
    dailyVoteRoot: computedDailyVoteRoot,
    verifiedComments: allComments.length,
    verifiedActions: allActions.length,
    top30: recomputedTop30,
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function runSelfTest() {
  const store = new Map();
  const appId = "commentprotocol";
  const authors = [nacl.sign.keyPair(), nacl.sign.keyPair(), nacl.sign.keyPair()];
  const voters = [nacl.sign.keyPair(), nacl.sign.keyPair()];

  const commentLeaves = [];
  const commentLeafBufs = [];
  const commentRecords = [];

  for (let i = 0; i < 3; i++) {
    const kp = authors[i];
    const author = bs58.encode(kp.publicKey);
    const targetUrl = "https://example.com/article";
    const target_hash = sha256Hex(`url:${targetUrl}`);
    const unsigned = {
      protocol: "comment-protocol",
      schema: "comment.v1",
      author,
      target: { type: "url", id: targetUrl },
      target_hash,
      parent: null,
      body: `Option 3 verifiable comment #${i + 1}`,
      body_format: "plain_text",
      created_at: new Date(1765700000000 + i * 1000).toISOString(),
      nonce: `c-nonce-${i + 1}`,
      client: "verify-self-test",
    };
    const sig = bs58.encode(
      nacl.sign.detached(new TextEncoder().encode(buildCommentSigMsg(unsigned)), kp.secretKey),
    );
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
    commentLeafBufs.push(leafBuf);
    commentLeaves.push({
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
    commentRecords.push({ commentId, cid, cidHash, author, kp });
  }

  const commentRoot = buildMerkleRoot(commentLeafBufs).toString("hex");
  const commentManifestCid = `QmTestManifest${"B".repeat(32)}`;
  const commentManifest = {
    version: 1,
    schema: "comment-protocol-batch-manifest.v1",
    anchor: "solana-memo-v2",
    appId,
    onChainBatchId: "1001",
    merkleRoot: commentRoot,
    leafCount: commentLeaves.length,
    leaves: commentLeaves,
  };
  store.set(commentManifestCid, commentManifest);

  // Build signed actions:
  // - 2 voters upvote comment #2 (cmt_2 -> score 3)
  // - Duplicate upvote from voter 0 on cmt_2 (must deduplicate -> still score 3!)
  // - Self-vote attempt from author 0 on cmt_1 (must be ignored -> score stays 1!)
  // - Author 2 deletes cmt_3 with delete.v1 (must be excluded from Top 30!)
  const signVote = (voterKp, targetRec, value, tsMs, nonce) => {
    const unsigned = {
      protocol: "comment-protocol",
      schema: "vote.v1",
      voter: bs58.encode(voterKp.publicKey),
      comment_id: targetRec.commentId,
      comment_cid_hash: targetRec.cidHash,
      value,
      created_at: new Date(tsMs).toISOString(),
      nonce,
      client: "verify-self-test",
    };
    const sig = bs58.encode(
      nacl.sign.detached(new TextEncoder().encode(buildVoteSigMsg(unsigned)), voterKp.secretKey),
    );
    return { ...unsigned, signature: sig };
  };

  const signDelete = (rec, tsMs, nonce) => {
    const unsigned = {
      protocol: "comment-protocol",
      schema: "delete.v1",
      author: rec.author,
      comment_id: rec.commentId,
      comment_cid_hash: rec.cidHash,
      created_at: new Date(tsMs).toISOString(),
      nonce,
      client: "verify-self-test",
    };
    const sig = bs58.encode(
      nacl.sign.detached(new TextEncoder().encode(buildDeleteSigMsg(unsigned)), rec.kp.secretKey),
    );
    return { ...unsigned, signature: sig };
  };

  const actions = [
    signVote(voters[0], commentRecords[1], 1, 1765700010000, "v1"),
    signVote(voters[0], commentRecords[1], 1, 1765700020000, "v1-dup"),
    signVote(voters[1], commentRecords[1], 1, 1765700030000, "v2"),
    signVote(commentRecords[0].kp, commentRecords[0], 1, 1765700040000, "v-self"),
    signDelete(commentRecords[2], 1765700050000, "del-3"),
  ];

  const actionLeafBufs = actions.map(leafHashForAction);
  const actionRoot = buildMerkleRoot(actionLeafBufs).toString("hex");
  const actionBundleCid = `QmTestActions${"C".repeat(33)}`;
  const actionBundle = {
    version: 1,
    schema: "comment-protocol-action-batch.v1",
    anchor: "solana-memo-v2",
    appId,
    onChainBatchId: "2002",
    merkleRoot: actionRoot,
    actionCount: actions.length,
    leaves: actions.map((action, leafIndex) => ({
      leafIndex,
      leafHash: actionLeafBufs[leafIndex].toString("hex"),
      kind: action.schema === "delete.v1" ? "delete" : "vote",
      action,
    })),
  };
  store.set(actionBundleCid, actionBundle);

  // Build Daily Tally Receipt
  const rootInputs = [
    `c:${appId}:${commentRoot}`,
    `a:${appId}:${actionRoot}`,
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const dailyVoteRoot = buildMerkleRoot(
    rootInputs.map((e) => Buffer.from(sha256Hex(`daily-root-leaf:${e}`), "hex")),
  ).toString("hex");

  const receipt = {
    version: 1,
    schema: "comment-protocol-tally-receipt.v1",
    anchor: "solana-memo-v2",
    epochDate: "2026-12-14",
    topicType: "domain",
    topicKey: "example.com",
    dailyVoteRoot,
    commentBatches: [{ appId, merkleRoot: commentRoot, manifestCid: commentManifestCid }],
    actionBatches: [{ appId, merkleRoot: actionRoot, bundleCid: actionBundleCid }],
    top30: [
      { rank: 1, wallet: commentRecords[1].author, score: 3, commentCount: 1 },
      { rank: 2, wallet: commentRecords[0].author, score: 1, commentCount: 1 },
    ],
  };

  const fetchMock = async (cid) => store.get(cid);
  const tallyResult = await verifyTallyReceipt(receipt, dailyVoteRoot, fetchMock);
  assert(tallyResult.verifiedComments === 3, "expected 3 verified comments");
  assert(tallyResult.verifiedActions === 5, "expected 5 verified signed actions");
  assert(tallyResult.top30.length === 2, "author-deleted comment #3 must be excluded");
  assert(tallyResult.top30[0].score === 3, "duplicate vote must deduplicate to score 3");
  assert(tallyResult.top30[1].score === 1, "self-vote must be rejected so score stays 1");

  // Tamper checks:
  // 1) Altered comment body
  const tamperedStore = new Map(store);
  tamperedStore.set(commentRecords[0].cid, {
    ...store.get(commentRecords[0].cid),
    body: "TAMPERED",
  });
  let tamperedBodyRejected = false;
  try {
    await verifyTallyReceipt(receipt, dailyVoteRoot, async (cid) => tamperedStore.get(cid));
  } catch {
    tamperedBodyRejected = true;
  }
  assert(tamperedBodyRejected, "tampered comment body must fail");

  // 2) Fake Top-30 winner in tally receipt
  let fakeWinnerRejected = false;
  try {
    await verifyTallyReceipt(
      {
        ...receipt,
        top30: [
          { rank: 1, wallet: commentRecords[0].author, score: 99, commentCount: 1 },
          { rank: 2, wallet: commentRecords[1].author, score: 3, commentCount: 1 },
        ],
      },
      dailyVoteRoot,
      fetchMock,
    );
  } catch {
    fakeWinnerRejected = true;
  }
  assert(fakeWinnerRejected, "forged Top-30 leaderboard must fail");

  // 3) Forged vote signature inside action bundle
  const forgedStore = new Map(store);
  forgedStore.set(actionBundleCid, {
    ...actionBundle,
    leaves: actionBundle.leaves.map((l, idx) =>
      idx === 0 ? { ...l, action: { ...l.action, value: -1 } } : l,
    ),
  });
  let forgedVoteRejected = false;
  try {
    await verifyTallyReceipt(receipt, dailyVoteRoot, async (cid) => forgedStore.get(cid));
  } catch {
    forgedVoteRejected = true;
  }
  assert(forgedVoteRejected, "forged vote value must fail");

  console.log(
    JSON.stringify(
      {
        ok: true,
        selfTest: "passed",
        verifiedComments: tallyResult.verifiedComments,
        verifiedActions: tallyResult.verifiedActions,
        top30Count: tallyResult.top30.length,
        dailyVoteRoot,
        tamperChecks: {
          tamperedBodyRejected,
          fakeWinnerRejected,
          forgedVoteRejected,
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
    else if (token === "--actions") args.actions = argv[++i];
    else if (token === "--tally") args.tally = argv[++i];
    else if (token === "--expected-root") args.expectedRoot = argv[++i];
    else if (token === "--expected-vote-root") args.expectedVoteRoot = argv[++i];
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
    args.rpc || process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";

  if (args.manifest) {
    const manifest = await fetchIpfsJson(args.manifest);
    const result = await verifyCommentManifest(manifest, args.expectedRoot, fetchIpfsJson);
    console.log(JSON.stringify({ ok: true, manifestCid: args.manifest, ...result }, null, 2));
    return;
  }
  if (args.actions) {
    const bundle = await fetchIpfsJson(args.actions);
    const result = await verifyActionBundle(bundle, args.expectedRoot);
    console.log(JSON.stringify({ ok: true, bundleCid: args.actions, ...result }, null, 2));
    return;
  }
  if (args.tally) {
    const receipt = await fetchIpfsJson(args.tally);
    const result = await verifyTallyReceipt(receipt, args.expectedVoteRoot, fetchIpfsJson);
    console.log(JSON.stringify({ ok: true, receiptCid: args.tally, ...result }, null, 2));
    return;
  }

  const txSigs = [];
  if (args.tx) {
    txSigs.push(args.tx);
  } else if (args.wallet) {
    const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.min(args.limit, 50) : 10;
    const sigs = await solanaRpc(rpcUrl, "getSignaturesForAddress", [args.wallet, { limit }]);
    for (const s of sigs ?? []) {
      if (!s.err && s.signature) txSigs.push(s.signature);
    }
  } else {
    console.error(
      "Usage:\n" +
        "  node scripts/verify-from-solana.mjs --self-test\n" +
        "  node scripts/verify-from-solana.mjs --tx <solanaTxSignature> [--rpc <url>]\n" +
        "  node scripts/verify-from-solana.mjs --wallet <committerWallet> [--limit 10] [--rpc <url>]\n" +
        "  node scripts/verify-from-solana.mjs --manifest <ipfsManifestCid> [--expected-root <hex>]\n" +
        "  node scripts/verify-from-solana.mjs --actions <ipfsActionBundleCid> [--expected-root <hex>]\n" +
        "  node scripts/verify-from-solana.mjs --tally <ipfsTallyReceiptCid> [--expected-vote-root <hex>]",
    );
    process.exit(1);
  }

  const verifiedBatches = [];
  for (const sig of txSigs) {
    const tx = await solanaRpc(rpcUrl, "getTransaction", [
      sig,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 },
    ]);
    if (!tx) {
      throw new Error(`Transaction not found on Solana RPC: ${sig}`);
    }
    if (tx.meta?.err) {
      throw new Error(`Solana transaction failed on-chain (${sig}): ${JSON.stringify(tx.meta.err)}`);
    }
    const memos = extractProtocolMemosFromTx(tx);
    if (args.tx && memos.length === 0) {
      throw new Error(`No Comment Protocol SPL Memo found in transaction ${sig}`);
    }
    for (const memo of memos) {
      const payload = await fetchIpfsJson(memo.m);
      let result;
      if (memo.t === "actions") {
        result = await verifyActionBundle(payload, memo.r);
      } else if (memo.t === "tally") {
        result = await verifyTallyReceipt(payload, memo.vr, fetchIpfsJson);
      } else {
        result = await verifyCommentManifest(payload, memo.r, fetchIpfsJson);
      }
      verifiedBatches.push({
        txSignature: sig,
        blockTime: tx?.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
        cid: memo.m,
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
