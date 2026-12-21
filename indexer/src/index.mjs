#!/usr/bin/env node
/**
 * Comment Protocol — Standalone Open-Source Community Indexer
 *
 * Syncs purely from Solana RPC (SPL Memo v2) + Arweave + IPFS gateways with
 * ZERO dependency on commentprotocol.com or Postgres. Verifies every Ed25519
 * signature, content-addressed commentId, and RFC-6962 Merkle root locally.
 *
 * Usage:
 *   node src/index.mjs             # Start HTTP indexer + Solana/Arweave sync loop
 *   node src/index.mjs --self-test # Run offline end-to-end cryptographic verification test
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { generateKeyPairSync, sign as ed25519Sign } from "node:crypto";
import {
  base58Decode,
  base58Encode,
  buildMerkleTree,
  computeContentAddressedCommentId,
  HEX_32_RE,
  leafHashForComment,
  merkleProofForLeaf,
  sha256Hex,
  verifyCanonicalComment,
  verifyCanonicalVote,
  verifyMerkleProof,
} from "./crypto.mjs";

const SOLANA_MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), "data");
const STATE_FILE = path.join(DATA_DIR, "indexer-state.json");
const SOLANA_RPC_URL =
  process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const ARWEAVE_GATEWAY = (
  process.env.ARWEAVE_GATEWAY_URL || "https://arweave.net"
).replace(/\/+$/, "");
const IPFS_GATEWAY = (
  process.env.IPFS_GATEWAY_URL || "https://gateway.pinata.cloud/ipfs"
).replace(/\/+$/, "");
const SYNC_INTERVAL_MS = Math.max(
  15_000,
  Number(process.env.SYNC_INTERVAL_MS || 60_000),
);
const WATCH_ADDRESSES = (
  process.env.SOLANA_WATCH_ADDRESSES ||
  "4gABtW8PD8chWvGgW32KxHMPF3L4rv2qqSRUFY96XSet"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function createEmptyState() {
  return {
    version: 1,
    lastSyncAt: null,
    cursors: {},
    seenTxs: {},
    comments: {}, // commentId -> CommentRecord
    votes: {}, // `${voter}:${commentId}` -> VoteRecord
    batches: {}, // merkleRoot -> BatchRecord
    receipts: [], // DailyTallyReceipt summaries
  };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return { ...createEmptyState(), ...parsed };
    }
  } catch (err) {
    console.warn("[indexer] Failed to read existing state, starting fresh:", err.message);
  }
  return createEmptyState();
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, STATE_FILE);
}

async function fetchJsonWithTimeout(url, timeoutMs = 12_000) {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > 2 * 1024 * 1024) return null;
  return JSON.parse(text);
}

async function fetchProtocolArtifact({ arweaveTxId, ipfsCid }) {
  if (arweaveTxId && /^[A-Za-z0-9_-]{43}$/.test(arweaveTxId)) {
    try {
      const fromAr = await fetchJsonWithTimeout(`${ARWEAVE_GATEWAY}/${arweaveTxId}`);
      if (fromAr) return { data: fromAr, daSource: "arweave" };
    } catch {
      /* fallback to IPFS */
    }
  }
  if (ipfsCid && /^[a-zA-Z0-9]{16,128}$/.test(ipfsCid)) {
    try {
      const fromIpfs = await fetchJsonWithTimeout(`${IPFS_GATEWAY}/${ipfsCid}`);
      if (fromIpfs) return { data: fromIpfs, daSource: "ipfs" };
    } catch {
      /* unavailable */
    }
  }
  return null;
}

async function solanaRpc(method, params) {
  const res = await fetch(SOLANA_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Solana RPC HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`Solana RPC error: ${body.error.message}`);
  return body.result;
}

function extractMemosFromRpcTx(txResult) {
  const out = [];
  const msg = txResult?.transaction?.message;
  if (!msg) return out;
  const keys = (msg.accountKeys || []).map((k) => (typeof k === "string" ? k : k.pubkey));
  for (const ix of msg.instructions || []) {
    const programId = ix.programId || keys[ix.programIdIndex];
    if (programId !== SOLANA_MEMO_PROGRAM_ID) continue;
    if (typeof ix.parsed === "string") {
      out.push(ix.parsed);
    } else if (typeof ix.data === "string") {
      try {
        out.push(base58Decode(ix.data).toString("utf8"));
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

function recomputeCommentScores(state) {
  for (const c of Object.values(state.comments)) {
    c.upvotes = 0;
    c.downvotes = 0;
    c.score = 1;
  }
  for (const v of Object.values(state.votes)) {
    const c = state.comments[v.comment_id];
    if (!c) continue;
    if (v.voter === c.authorWallet) continue;
    if (v.value === 1) {
      c.upvotes += 1;
      c.score += 1;
    } else if (v.value === -1) {
      c.downvotes += 1;
      c.score -= 1;
    }
  }
}

export function ingestVerifiedComment(state, comment, meta = {}) {
  if (!verifyCanonicalComment(comment)) return { ok: false, reason: "bad_sig" };
  const computedId = computeContentAddressedCommentId(comment);
  const id = meta.commentId || computedId;
  if (HEX_32_RE.test(id) && id !== computedId) {
    return { ok: false, reason: "content_id_mismatch" };
  }
  const existing = state.comments[id];
  state.comments[id] = {
    id,
    appId: meta.appId || existing?.appId || "extension",
    targetHash: comment.target_hash,
    targetType: comment.target?.type || "url",
    targetId: comment.target?.id || "",
    authorWallet: comment.author,
    authorUsername: null,
    parentId: comment.parent ?? null,
    body: comment.body,
    bodyFormat: comment.body_format || "plain_text",
    cid: meta.cid || existing?.cid || "",
    cidHash: meta.cidHash || (meta.cid ? sha256Hex(meta.cid) : existing?.cidHash || ""),
    signature: comment.signature,
    nonce: comment.nonce,
    client: comment.client,
    signedCreatedAt: comment.created_at,
    createdAt: comment.created_at,
    contentAddressed: id === computedId,
    commitmentStatus: meta.merkleRoot ? "committed" : existing?.commitmentStatus || "committed",
    verifiedOnChain: Boolean(meta.commitTxSignature || existing?.commitTxSignature),
    onChainBatchId: meta.onChainBatchId ?? existing?.onChainBatchId ?? null,
    commitTxSignature: meta.commitTxSignature ?? existing?.commitTxSignature ?? null,
    leafIndex: meta.leafIndex ?? existing?.leafIndex ?? null,
    leafHash: meta.leafHash ?? existing?.leafHash ?? null,
    merkleRoot: meta.merkleRoot ?? existing?.merkleRoot ?? null,
    merkleProof: meta.merkleProof ?? existing?.merkleProof ?? null,
    arweaveTxId: meta.arweaveTxId ?? existing?.arweaveTxId ?? null,
    source: meta.source ?? existing?.source ?? "solana_anchor",
    forceIncludeTxSig: meta.forceIncludeTxSig ?? existing?.forceIncludeTxSig ?? null,
    score: existing?.score ?? 1,
    upvotes: existing?.upvotes ?? 0,
    downvotes: existing?.downvotes ?? 0,
    authorHumanityTier: 0,
    authorReputation: 0,
    commentKind: comment.comment_kind || "human",
    agentDid: comment.agent_did || null,
    hasActiveStake: false,
    categoryTag: null,
  };
  return { ok: true, id };
}

export function ingestVerifiedVote(state, vote, meta = {}) {
  if (!verifyCanonicalVote(vote)) return { ok: false, reason: "bad_vote_sig" };
  const key = `${vote.voter}:${vote.comment_id}`;
  const prev = state.votes[key];
  if (
    prev &&
    `${vote.created_at}:${vote.nonce}` < `${prev.created_at}:${prev.nonce}`
  ) {
    return { ok: false, reason: "stale_vote" };
  }
  state.votes[key] = {
    ...vote,
    source: meta.source || "solana_anchor",
    commitTxSignature: meta.commitTxSignature || null,
    arweaveTxId: meta.arweaveTxId || null,
  };
  return { ok: true, key };
}

export async function processProtocolMemo(state, memoText, txSig, fetcher = fetchProtocolArtifact) {
  let memo;
  try {
    memo = JSON.parse(memoText);
  } catch {
    return { kind: "ignored" };
  }
  if (!memo || memo.p !== "comment-protocol" || memo.v !== 1) {
    return { kind: "ignored" };
  }

  // 1. Force-Include Comment (`t: "fc"`)
  if (memo.t === "fc") {
    const artifact = await fetcher({ arweaveTxId: memo.ar, ipfsCid: memo.cid });
    if (!artifact?.data) return { kind: "fc_missing_da" };
    const res = ingestVerifiedComment(state, artifact.data, {
      appId: memo.app || "extension",
      commentId: memo.id,
      cid: memo.cid || "",
      arweaveTxId: memo.ar || null,
      commitTxSignature: txSig,
      source: "solana_force_include",
      forceIncludeTxSig: txSig,
    });
    recomputeCommentScores(state);
    return { kind: "fc", ...res };
  }

  // 2. Force-Include Vote (`t: "fv"`)
  if (memo.t === "fv") {
    const vote = {
      protocol: "comment-protocol",
      schema: "vote.v1",
      voter: memo.w,
      comment_id: memo.cid,
      comment_cid_hash: memo.cch,
      value: memo.val,
      created_at: memo.ts,
      nonce: memo.n,
      client: memo.c,
      signature: memo.s,
    };
    const res = ingestVerifiedVote(state, vote, {
      source: "solana_force_include",
      commitTxSignature: txSig,
    });
    recomputeCommentScores(state);
    return { kind: "fv", ...res };
  }

  // 3. Daily Tally Receipt (`t: "tally"`)
  if (memo.t === "tally") {
    const artifact = await fetcher({ arweaveTxId: memo.ar, ipfsCid: memo.m });
    const receipt = artifact?.data || null;
    const entry = {
      txSignature: txSig,
      epochDate: memo.e,
      poolHashPrefix: memo.ph,
      dailyVoteRoot: memo.vr,
      receiptCid: memo.m || null,
      arweaveTxId: memo.ar || null,
      zkProofCid: memo.zk || null,
      zkProofArweaveTxId: memo.zkar || null,
      topicType: receipt?.topicType || null,
      topicKey: receipt?.topicKey || null,
      top30: receipt?.top30 || [],
    };
    const dupIdx = state.receipts.findIndex((r) => r.txSignature === txSig);
    if (dupIdx >= 0) state.receipts[dupIdx] = entry;
    else state.receipts.push(entry);
    return { kind: "tally", ok: true };
  }

  // 4. Signed Action Batch (`t: "actions"`)
  if (memo.t === "actions") {
    const artifact = await fetcher({ arweaveTxId: memo.ar, ipfsCid: memo.m });
    const bundle = artifact?.data;
    if (!bundle || !Array.isArray(bundle.leaves)) return { kind: "actions_missing_da" };
    let applied = 0;
    for (const leaf of bundle.leaves) {
      if (leaf?.kind === "vote" && leaf.action) {
        const res = ingestVerifiedVote(state, leaf.action, {
          source: "solana_action_batch",
          commitTxSignature: txSig,
          arweaveTxId: memo.ar || null,
        });
        if (res.ok) applied += 1;
      }
    }
    recomputeCommentScores(state);
    return { kind: "actions", applied };
  }

  // 5. Comment Batch Manifest (default comment batch memo with `r` + `m`/`ar`)
  if (typeof memo.r === "string" && HEX_32_RE.test(memo.r) && (memo.ar || memo.m)) {
    const artifact = await fetcher({ arweaveTxId: memo.ar, ipfsCid: memo.m });
    const manifest = artifact?.data;
    if (!manifest || !Array.isArray(manifest.leaves) || manifest.leaves.length === 0) {
      return { kind: "batch_missing_da" };
    }

    // Recompute RFC-6962 Merkle root locally and verify it matches the on-chain Solana Memo!
    const leafBufs = manifest.leaves.map((l) =>
      leafHashForComment({
        id: l.commentId,
        appId: manifest.appId || memo.app || "extension",
        targetHash: l.targetHash,
        cidHash: l.cidHash,
        author: l.author,
      }),
    );
    const { root, layers } = buildMerkleTree(leafBufs);
    const computedRoot = root.toString("hex");
    if (computedRoot !== memo.r) {
      return { kind: "batch_root_mismatch", expected: memo.r, computed: computedRoot };
    }

    state.batches[computedRoot] = {
      merkleRoot: computedRoot,
      appId: manifest.appId || memo.app || "extension",
      onChainBatchId: String(memo.b || ""),
      manifestCid: memo.m || null,
      arweaveTxId: memo.ar || null,
      commitTxSignature: txSig,
      leafCount: manifest.leaves.length,
    };

    let ingested = 0;
    for (let i = 0; i < manifest.leaves.length; i++) {
      const leaf = manifest.leaves[i];
      const proof = merkleProofForLeaf(layers, i);
      const leafHex = leafBufs[i].toString("hex");
      if (!verifyMerkleProof(leafHex, i, proof, computedRoot)) continue;

      const commentObj =
        leaf.comment ||
        (await fetcher({ arweaveTxId: leaf.arweaveTxId, ipfsCid: leaf.cid }))?.data;
      if (!commentObj) continue;

      const res = ingestVerifiedComment(state, commentObj, {
        appId: manifest.appId || memo.app || "extension",
        commentId: leaf.commentId,
        cid: leaf.cid,
        cidHash: leaf.cidHash,
        onChainBatchId: String(memo.b || ""),
        commitTxSignature: txSig,
        leafIndex: i,
        leafHash: leafHex,
        merkleRoot: computedRoot,
        merkleProof: proof,
        arweaveTxId: memo.ar || null,
        source: "solana_batch",
      });
      if (res.ok) ingested += 1;
    }

    recomputeCommentScores(state);
    return { kind: "batch", merkleRoot: computedRoot, ingested };
  }

  return { kind: "ignored" };
}

function buildThreadTree(state, targetHash, appId) {
  const matching = Object.values(state.comments).filter(
    (c) => c.targetHash === targetHash && (!appId || c.appId === appId),
  );
  matching.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));

  const byId = new Map();
  for (const c of matching) {
    byId.set(c.id, { ...c, replies: [] });
  }
  const roots = [];
  for (const node of byId.values()) {
    if (node.parentId && byId.has(node.parentId)) {
      byId.get(node.parentId).replies.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

async function syncOnce(state) {
  for (const addr of WATCH_ADDRESSES) {
    try {
      const opts = { limit: 25 };
      if (state.cursors[addr]) opts.until = state.cursors[addr];
      const sigs = await solanaRpc("getSignaturesForAddress", [addr, opts]);
      if (!Array.isArray(sigs) || sigs.length === 0) continue;

      for (const info of [...sigs].reverse()) {
        if (info.err || state.seenTxs[info.signature]) continue;
        const tx = await solanaRpc("getTransaction", [
          info.signature,
          { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 },
        ]);
        const memos = extractMemosFromRpcTx(tx);
        for (const m of memos) {
          await processProtocolMemo(state, m, info.signature);
        }
        state.seenTxs[info.signature] = Date.now();
      }
      state.cursors[addr] = sigs[0].signature;
    } catch (err) {
      console.warn(`[indexer] sync warning for ${addr}:`, err.message);
    }
  }
  state.lastSyncAt = new Date().toISOString();
  saveState(state);
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function startServer(state) {
  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    if (pathname === "/health" || pathname === "/api/v1/stats") {
      return sendJson(res, 200, {
        ok: true,
        service: "comment-protocol-community-indexer",
        solanaRpc: SOLANA_RPC_URL,
        arweaveGateway: ARWEAVE_GATEWAY,
        watchAddresses: WATCH_ADDRESSES,
        lastSyncAt: state.lastSyncAt,
        counts: {
          comments: Object.keys(state.comments).length,
          votes: Object.keys(state.votes).length,
          batches: Object.keys(state.batches).length,
          receipts: state.receipts.length,
        },
      });
    }

    const threadMatch = pathname.match(/^\/api\/v1\/thread\/([a-f0-9]{64})$/);
    if (threadMatch) {
      const targetHash = threadMatch[1];
      const appId = url.searchParams.get("appId") || undefined;
      const comments = buildThreadTree(state, targetHash, appId);
      return sendJson(res, 200, {
        indexer: "community-indexer",
        comments,
        viewerVotedIds: [],
      });
    }

    const proofMatch = pathname.match(/^\/api\/v1\/comment\/([a-zA-Z0-9_-]{1,128})\/proof$/);
    if (proofMatch) {
      const id = proofMatch[1];
      const c = state.comments[id];
      if (!c) return sendJson(res, 404, { error: "Comment not found" });
      return sendJson(res, 200, {
        commentId: c.id,
        contentAddressed: c.contentAddressed,
        cid: c.cid,
        cidHash: c.cidHash,
        verified: Boolean(c.merkleRoot && c.commitTxSignature),
        source: c.source,
        forceIncludeTxSig: c.forceIncludeTxSig,
        leafIndex: c.leafIndex,
        leafHash: c.leafHash,
        merkleRoot: c.merkleRoot,
        merkleProof: c.merkleProof || [],
        solanaTx: c.commitTxSignature,
        arweaveTxId: c.arweaveTxId,
        arweaveUrl: c.arweaveTxId ? `${ARWEAVE_GATEWAY}/${c.arweaveTxId}` : null,
        commitmentStatus: c.commitmentStatus,
        signature: c.signature,
        nonce: c.nonce,
        client: c.client,
      });
    }

    const receiptsMatch = pathname.match(/^\/api\/v1\/pools\/([^/]+)\/([^/]+)\/receipts$/);
    if (receiptsMatch) {
      const topicType = decodeURIComponent(receiptsMatch[1]);
      const topicKey = decodeURIComponent(receiptsMatch[2]);
      const matching = state.receipts.filter(
        (r) => r.topicType === topicType && r.topicKey === topicKey,
      );
      return sendJson(res, 200, { topicType, topicKey, receipts: matching });
    }

    return sendJson(res, 404, { error: "Not found" });
  });

  server.listen(PORT, () => {
    console.log(
      `[indexer] Comment Protocol Community Indexer listening on http://0.0.0.0:${PORT}`,
    );
  });
}

async function runSelfTest() {
  const state = createEmptyState();
  const makeWallet = () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spki = publicKey.export({ format: "der", type: "spki" });
    const rawPub = spki.subarray(spki.length - 32);
    return { pubkey: base58Encode(rawPub), privateKey };
  };

  const author = makeWallet();
  const voter = makeWallet();
  const targetId = "https://example.com/article";
  const targetHash = sha256Hex(`url:${targetId}`);
  const createdAt = "2026-12-21T15:00:00.000Z";
  const body = "Decentralized comment verified purely from Solana + Arweave!";

  const unsigned = {
    protocol: "comment-protocol",
    schema: "comment.v1",
    author: author.pubkey,
    target: { type: "url", id: targetId },
    target_hash: targetHash,
    parent: null,
    body,
    body_format: "plain_text",
    created_at: createdAt,
    nonce: "selftest-nonce-1",
    client: "community-indexer-test",
  };
  const sigMsg = [
    "COMMENT_PROTOCOL_COMMENT_V1",
    unsigned.schema,
    unsigned.author,
    unsigned.target_hash,
    "",
    sha256Hex(unsigned.body),
    unsigned.created_at,
    unsigned.nonce,
    unsigned.client,
  ].join("\n");
  const sig = base58Encode(ed25519Sign(null, Buffer.from(sigMsg, "utf8"), author.privateKey));
  const signedComment = { ...unsigned, signature: sig };
  const commentId = computeContentAddressedCommentId(signedComment);
  const cid = "bafkreiselftestcommentcid1234567890abcdef";
  const cidHash = sha256Hex(cid);

  // Build simulated batch manifest + Merkle root
  const leafBuf = leafHashForComment({
    id: commentId,
    appId: "extension",
    targetHash,
    cidHash,
    author: author.pubkey,
  });
  const { root } = buildMerkleTree([leafBuf]);
  const merkleRoot = root.toString("hex");
  const arTx = "A".repeat(43);

  const mockArtifacts = {
    [arTx]: {
      version: 1,
      schema: "comment-protocol-batch-manifest.v1",
      appId: "extension",
      merkleRoot,
      leaves: [
        {
          leafIndex: 0,
          commentId,
          cid,
          cidHash,
          targetHash,
          author: author.pubkey,
          comment: signedComment,
        },
      ],
    },
  };
  const mockFetch = async ({ arweaveTxId }) =>
    mockArtifacts[arweaveTxId] ? { data: mockArtifacts[arweaveTxId], daSource: "arweave" } : null;

  const batchMemo = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    app: "extension",
    b: "1",
    n: 1,
    r: merkleRoot,
    ar: arTx,
  });
  const batchRes = await processProtocolMemo(state, batchMemo, "SimBatchTxSig1111", mockFetch);
  if (batchRes.kind !== "batch" || batchRes.ingested !== 1) {
    throw new Error(`Batch ingest failed: ${JSON.stringify(batchRes)}`);
  }

  // Test Force-Include Vote (`t: "fv"`)
  const voteMsg = [
    "COMMENT_PROTOCOL_VOTE_V1",
    "vote.v1",
    voter.pubkey,
    commentId,
    cidHash,
    "1",
    "2026-12-21T15:05:00.000Z",
    "fv-nonce-1",
    "extension",
  ].join("\n");
  const voteSig = base58Encode(ed25519Sign(null, Buffer.from(voteMsg, "utf8"), voter.privateKey));
  const fvMemo = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    t: "fv",
    cid: commentId,
    cch: cidHash,
    val: 1,
    w: voter.pubkey,
    n: "fv-nonce-1",
    ts: "2026-12-21T15:05:00.000Z",
    c: "extension",
    s: voteSig,
  });
  const fvRes = await processProtocolMemo(state, fvMemo, "SimForceVoteTxSig2222", mockFetch);
  if (fvRes.kind !== "fv" || !fvRes.ok) {
    throw new Error(`Force-vote ingest failed: ${JSON.stringify(fvRes)}`);
  }

  const thread = buildThreadTree(state, targetHash, "extension");
  if (thread.length !== 1 || thread[0].id !== commentId || thread[0].score !== 2) {
    throw new Error(`Unexpected thread output: ${JSON.stringify(thread)}`);
  }
  if (!thread[0].contentAddressed || !thread[0].verifiedOnChain || thread[0].arweaveTxId !== arTx) {
    throw new Error("Missing verification metadata on indexed node");
  }

  console.log(
    `[indexer self-test] PASS — verified content-addressed commentId (${commentId.slice(0, 12)}...), RFC-6962 Merkle root, Ed25519 comment & force-vote signatures, score=${thread[0].score}`,
  );
}

if (process.argv.includes("--self-test")) {
  runSelfTest().catch((err) => {
    console.error("[indexer self-test] FAIL:", err);
    process.exit(1);
  });
} else {
  const state = loadState();
  startServer(state);
  void syncOnce(state);
  setInterval(() => {
    void syncOnce(state);
  }, SYNC_INTERVAL_MS);
}
