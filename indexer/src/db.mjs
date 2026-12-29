/**
 * SQLite WAL Storage Layer for Comment Protocol Community Indexer
 *
 * Uses Node.js built-in `node:sqlite` (`DatabaseSync`, Node >=22.13.0) with
 * zero external npm dependencies. Keeps resident memory flat (<100 MB even at
 * 500k+ comments) by serving thread/comment/stats queries directly from indexed
 * SQLite tables instead of retaining duplicate comment payloads in V8 heap.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = "3";
const VALID_PRAGMA_NAME_RE = /^[a-zA-Z0-9_]+$/;
const VALID_CHECKPOINT_MODES = new Set(["PASSIVE", "FULL", "RESTART", "TRUNCATE"]);
const STANDARD_COMMENT_KEYS = new Set([
  "protocol",
  "schema",
  "author",
  "target",
  "target_hash",
  "parent",
  "body",
  "body_format",
  "created_at",
  "nonce",
  "client",
  "signature",
  "comment_kind",
  "agent_did",
]);

/**
 * Extracts only non-standard/omitted canonical metadata needed to losslessly
 * reconstruct the exact signed `comment.v1` object for `/proof` without storing
 * duplicate copies of `body`, `author`, `signature`, etc.
 * Returns `null` for standard canonical comments (zero extra bytes).
 */
export function extractCanonicalExtras(comment) {
  if (!comment || typeof comment !== "object") return null;
  const extras = {};
  let hasAny = false;

  if (comment.target && typeof comment.target === "object") {
    if (!Object.hasOwn(comment.target, "type") || comment.target.type === undefined) {
      extras.__omitTargetType = true;
      hasAny = true;
    } else if (!comment.target.type || typeof comment.target.type !== "string") {
      extras.__rawTargetType = comment.target.type;
      hasAny = true;
    }
    if (!Object.hasOwn(comment.target, "id") || comment.target.id === undefined) {
      extras.__omitTargetId = true;
      hasAny = true;
    } else if (!comment.target.id || typeof comment.target.id !== "string") {
      extras.__rawTargetId = comment.target.id;
      hasAny = true;
    }
    for (const tk of Object.keys(comment.target)) {
      if (
        tk !== "type" &&
        tk !== "id" &&
        tk !== "__proto__" &&
        tk !== "constructor" &&
        tk !== "prototype" &&
        comment.target[tk] !== undefined
      ) {
        if (!extras.__targetExtra) extras.__targetExtra = {};
        extras.__targetExtra[tk] = comment.target[tk];
        hasAny = true;
      }
    }
  }

  if (!Object.hasOwn(comment, "parent") || comment.parent === undefined) {
    extras.__omitParent = true;
    hasAny = true;
  } else if (comment.parent !== null && !comment.parent) {
    extras.__rawParent = comment.parent;
    hasAny = true;
  }

  if (!Object.hasOwn(comment, "body_format") || comment.body_format === undefined) {
    extras.__omitBodyFormat = true;
    hasAny = true;
  } else if (!comment.body_format || typeof comment.body_format !== "string") {
    extras.__rawBodyFormat = comment.body_format;
    hasAny = true;
  }

  if (Object.hasOwn(comment, "comment_kind") && comment.comment_kind !== undefined) {
    extras.__hasCommentKind = true;
    if (!comment.comment_kind || typeof comment.comment_kind !== "string") {
      extras.__rawCommentKind = comment.comment_kind;
    }
    hasAny = true;
  }

  if (Object.hasOwn(comment, "agent_did") && comment.agent_did !== undefined) {
    extras.__hasAgentDid = true;
    if (!comment.agent_did || typeof comment.agent_did !== "string") {
      extras.__rawAgentDid = comment.agent_did;
    }
    hasAny = true;
  }

  for (const key of Object.keys(comment)) {
    if (
      !STANDARD_COMMENT_KEYS.has(key) &&
      key !== "__proto__" &&
      key !== "constructor" &&
      key !== "prototype" &&
      comment[key] !== undefined
    ) {
      if (!extras.__extra) extras.__extra = {};
      extras.__extra[key] = comment[key];
      hasAny = true;
    }
  }
  return hasAny ? extras : null;
}

/**
 * Reconstructs the canonical signed `comment.v1` JSON object on demand from a
 * compact comment record without retaining a duplicate `object` blob in RAM or DB.
 */
export function reconstructCanonicalComment(record) {
  if (!record || typeof record !== "object") return null;
  const extras = record._canonicalExtras ?? null;
  const target = {};
  if (!extras?.__omitTargetType) {
    target.type =
      extras && Object.hasOwn(extras, "__rawTargetType")
        ? extras.__rawTargetType
        : record.targetType !== undefined
          ? record.targetType
          : "url";
  }
  if (!extras?.__omitTargetId) {
    target.id =
      extras && Object.hasOwn(extras, "__rawTargetId")
        ? extras.__rawTargetId
        : record.targetId !== undefined
          ? record.targetId
          : "";
  }
  if (extras?.__targetExtra && typeof extras.__targetExtra === "object") {
    for (const [tk, tv] of Object.entries(extras.__targetExtra)) {
      if (tk !== "__proto__" && tk !== "constructor" && tk !== "prototype") {
        target[tk] = tv;
      }
    }
  }

  const obj = {
    protocol: "comment-protocol",
    schema: "comment.v1",
    author: record.authorWallet,
    target,
    target_hash: record.targetHash,
    body: record.body,
    created_at: record.signedCreatedAt || record.createdAt,
    nonce: record.nonce,
    client: record.client,
    signature: record.signature,
  };
  if (!extras?.__omitParent) {
    obj.parent =
      extras && Object.hasOwn(extras, "__rawParent")
        ? extras.__rawParent
        : record.parentId !== undefined
          ? record.parentId
          : null;
  }
  if (!extras?.__omitBodyFormat) {
    obj.body_format =
      extras && Object.hasOwn(extras, "__rawBodyFormat")
        ? extras.__rawBodyFormat
        : record.bodyFormat !== undefined
          ? record.bodyFormat
          : "plain_text";
  }
  if (extras?.__hasCommentKind) {
    obj.comment_kind = Object.hasOwn(extras, "__rawCommentKind")
      ? extras.__rawCommentKind
      : record.commentKind !== undefined
        ? record.commentKind
        : "human";
  }
  if (
    extras?.__hasAgentDid ||
    (record.agentDid !== null && record.agentDid !== undefined)
  ) {
    obj.agent_did =
      extras && Object.hasOwn(extras, "__rawAgentDid")
        ? extras.__rawAgentDid
        : record.agentDid !== undefined
          ? record.agentDid
          : null;
  }
  if (extras?.__extra && typeof extras.__extra === "object") {
    for (const [k, v] of Object.entries(extras.__extra)) {
      if (k !== "__proto__" && k !== "constructor" && k !== "prototype") {
        obj[k] = v;
      }
    }
  }
  return obj;
}

function parseJsonSafe(raw, fallback = null) {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function rowToCommentRecord(row) {
  if (!row) return null;
  const extras = parseJsonSafe(row.canonical_extras_json, null);
  const record = {
    id: row.comment_id,
    appId: row.app_id,
    targetHash: row.target_hash,
    targetType: row.target_type,
    targetId: row.target_id,
    authorWallet: row.author_wallet,
    authorUsername: row.author_username ?? null,
    parentId: row.parent_id ?? null,
    body: row.body,
    bodyFormat: row.body_format,
    cid: row.cid,
    cidHash: row.cid_hash,
    signature: row.signature,
    nonce: row.nonce,
    client: row.client,
    signedCreatedAt: row.signed_created_at,
    createdAt: row.created_at,
    contentAddressed: Boolean(row.content_addressed),
    commitmentStatus: row.commitment_status,
    verifiedOnChain: Boolean(row.verified_on_chain),
    onChainBatchId: row.on_chain_batch_id ?? null,
    commitTxSignature: row.commit_tx_signature ?? null,
    manifestCid: row.manifest_cid ?? null,
    treeId: row.tree_id ?? null,
    leafIndex: row.leaf_index ?? null,
    leafHash: row.leaf_hash ?? null,
    merkleRoot: row.merkle_root ?? null,
    merkleProof: parseJsonSafe(row.merkle_proof_json, null),
    arweaveTxId: row.arweave_tx_id ?? null,
    source: row.source,
    forceIncludeTxSig: row.force_include_tx_sig ?? null,
    score: Number(row.score),
    upvotes: Number(row.upvotes),
    downvotes: Number(row.downvotes),
    deleted: Boolean(row.deleted),
    hidden: Boolean(row.hidden),
    warned: Boolean(row.warned),
    deletedAt: row.deleted_at ?? null,
    deleteSignature: row.delete_signature ?? null,
    moderationAction: row.moderation_action ?? null,
    authorHumanityTier: Number(row.author_humanity_tier),
    authorReputation: Number(row.author_reputation),
    commentKind: row.comment_kind,
    agentDid: row.agent_did ?? null,
    hasActiveStake: Boolean(row.has_active_stake),
    categoryTag: row.category_tag ?? null,
  };
  if (extras) {
    record._canonicalExtras = extras;
  }
  return record;
}

function rowToVoteRecord(row) {
  if (!row) return null;
  return {
    protocol: "comment-protocol",
    schema: "vote.v1",
    voter: row.voter,
    comment_id: row.comment_id,
    comment_cid_hash: row.comment_cid_hash,
    value: Number(row.value),
    created_at: row.created_at,
    nonce: row.nonce,
    client: row.client,
    signature: row.signature,
    source: row.source,
    commitTxSignature: row.commit_tx_signature ?? null,
    arweaveTxId: row.arweave_tx_id ?? null,
  };
}

function rowToDeleteRecord(row) {
  if (!row) return null;
  return {
    protocol: "comment-protocol",
    schema: "delete.v1",
    author: row.author,
    comment_id: row.comment_id,
    comment_cid_hash: row.comment_cid_hash,
    created_at: row.created_at,
    nonce: row.nonce,
    client: row.client,
    signature: row.signature,
    source: row.source,
    commitTxSignature: row.commit_tx_signature ?? null,
    arweaveTxId: row.arweave_tx_id ?? null,
  };
}

function rowToModerationRecord(row) {
  if (!row) return null;
  return {
    protocol: "comment-protocol",
    schema: "moderation.v1",
    moderator: row.moderator,
    comment_id: row.comment_id,
    action: row.action,
    note_hash: row.note_hash,
    created_at: row.created_at,
    nonce: row.nonce,
    client: row.client,
    signature: row.signature,
    source: row.source,
    commitTxSignature: row.commit_tx_signature ?? null,
    arweaveTxId: row.arweave_tx_id ?? null,
  };
}

function rowToBatchRecord(row) {
  if (!row) return null;
  return {
    merkleRoot: row.merkle_root,
    appId: row.app_id,
    onChainBatchId: row.on_chain_batch_id,
    treeIdHash: row.tree_id_hash ?? null,
    manifestCid: row.manifest_cid ?? null,
    arweaveTxId: row.arweave_tx_id ?? null,
    commitTxSignature: row.commit_tx_signature ?? null,
    leafCount: Number(row.leaf_count),
  };
}

function rowToTallyRecord(row) {
  if (!row) return null;
  return {
    txSignature: row.tx_signature,
    epochDate: row.epoch_date,
    poolHash: row.pool_hash,
    poolHashPrefix: row.pool_hash_prefix,
    dailyVoteRoot: row.daily_vote_root,
    receiptCid: row.receipt_cid ?? null,
    arweaveTxId: row.arweave_tx_id ?? null,
    zkProofCid: row.zk_proof_cid ?? null,
    zkProofArweaveTxId: row.zk_proof_arweave_tx_id ?? null,
    topicType: row.topic_type,
    topicKey: row.topic_key,
    top30: parseJsonSafe(row.top30_json, []),
  };
}

export class IndexerDb {
  constructor(dbPath, options = {}) {
    this.dbPath = dbPath;
    this.writeOps = 0;
    this._txDepth = 0;
    this._closed = false;

    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this._applyPragmas();
    this._initSchema();
    this._prepareStatements();

    if (options.legacyJsonPath) {
      this.migrateFromLegacyJsonIfEmpty(options.legacyJsonPath);
    }
  }

  _applyPragmas() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -16000;
      PRAGMA temp_store = MEMORY;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = OFF;
      PRAGMA wal_autocheckpoint = 1000;
      PRAGMA journal_size_limit = 67108864;
    `);
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE TABLE IF NOT EXISTS sync_cursors (
        addr TEXT PRIMARY KEY,
        cursor TEXT,
        last_slot INTEGER,
        pagination_slot INTEGER,
        pagination_filter_slot INTEGER,
        pagination_token TEXT
      );

      CREATE TABLE IF NOT EXISTS seen_txs (
        tx_sig TEXT PRIMARY KEY,
        slot INTEGER,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_seen_txs_slot_ts ON seen_txs (slot, ts);

      CREATE TABLE IF NOT EXISTS tx_retries (
        tx_sig TEXT PRIMARY KEY,
        retries INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tx_retries_updated ON tx_retries (updated_at);

      CREATE TABLE IF NOT EXISTS anchors (
        tx_signature TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        app_id TEXT,
        merkle_root TEXT,
        arweave_tx_id TEXT,
        ipfs_cid TEXT,
        slot INTEGER,
        indexed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_anchors_kind ON anchors (kind);

      CREATE TABLE IF NOT EXISTS batches (
        merkle_root TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        on_chain_batch_id TEXT NOT NULL DEFAULT '',
        tree_id_hash TEXT,
        manifest_cid TEXT,
        arweave_tx_id TEXT,
        commit_tx_signature TEXT,
        leaf_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS comments (
        comment_id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL DEFAULT 'extension',
        target_hash TEXT NOT NULL,
        target_type TEXT NOT NULL DEFAULT 'url',
        target_id TEXT NOT NULL DEFAULT '',
        author_wallet TEXT NOT NULL,
        author_username TEXT,
        parent_id TEXT,
        body TEXT NOT NULL,
        body_format TEXT NOT NULL DEFAULT 'plain_text',
        cid TEXT NOT NULL DEFAULT '',
        cid_hash TEXT NOT NULL DEFAULT '',
        signature TEXT NOT NULL,
        nonce TEXT NOT NULL,
        client TEXT NOT NULL,
        signed_created_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        content_addressed INTEGER NOT NULL DEFAULT 1,
        commitment_status TEXT NOT NULL DEFAULT 'indexed',
        verified_on_chain INTEGER NOT NULL DEFAULT 0,
        on_chain_batch_id TEXT,
        commit_tx_signature TEXT,
        manifest_cid TEXT,
        tree_id TEXT,
        leaf_index INTEGER,
        leaf_hash TEXT,
        merkle_root TEXT,
        merkle_proof_json TEXT,
        arweave_tx_id TEXT,
        source TEXT NOT NULL DEFAULT 'solana_anchor',
        force_include_tx_sig TEXT,
        score INTEGER NOT NULL DEFAULT 1,
        upvotes INTEGER NOT NULL DEFAULT 0,
        downvotes INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        warned INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        delete_signature TEXT,
        moderation_action TEXT,
        author_humanity_tier INTEGER NOT NULL DEFAULT 0,
        author_reputation INTEGER NOT NULL DEFAULT 0,
        comment_kind TEXT NOT NULL DEFAULT 'human',
        agent_did TEXT,
        has_active_stake INTEGER NOT NULL DEFAULT 0,
        category_tag TEXT,
        canonical_extras_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_comments_target_hash_created ON comments (target_hash, created_at);
      CREATE INDEX IF NOT EXISTS idx_comments_target_app_created ON comments (target_hash, app_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_comments_author_wallet ON comments (author_wallet);
      CREATE INDEX IF NOT EXISTS idx_comments_created_at ON comments (created_at);
      CREATE INDEX IF NOT EXISTS idx_comments_merkle_root ON comments (merkle_root);

      CREATE TABLE IF NOT EXISTS votes (
        vote_key TEXT PRIMARY KEY,
        voter TEXT NOT NULL,
        comment_id TEXT NOT NULL,
        comment_cid_hash TEXT NOT NULL,
        value INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        nonce TEXT NOT NULL,
        client TEXT NOT NULL,
        signature TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'solana_anchor',
        commit_tx_signature TEXT,
        arweave_tx_id TEXT,
        is_orphan INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_votes_comment_id ON votes (comment_id);
      CREATE INDEX IF NOT EXISTS idx_votes_voter ON votes (voter);

      CREATE TABLE IF NOT EXISTS deletes (
        comment_id TEXT PRIMARY KEY,
        author TEXT NOT NULL,
        comment_cid_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        nonce TEXT NOT NULL,
        client TEXT NOT NULL,
        signature TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'solana_action_batch',
        commit_tx_signature TEXT,
        arweave_tx_id TEXT
      );

      CREATE TABLE IF NOT EXISTS moderations (
        comment_id TEXT PRIMARY KEY,
        moderator TEXT NOT NULL,
        action TEXT NOT NULL,
        note_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        nonce TEXT NOT NULL,
        client TEXT NOT NULL,
        signature TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'solana_action_batch',
        commit_tx_signature TEXT,
        arweave_tx_id TEXT
      );

      CREATE TABLE IF NOT EXISTS tallies (
        tx_signature TEXT PRIMARY KEY,
        epoch_date TEXT NOT NULL,
        pool_hash TEXT NOT NULL,
        pool_hash_prefix TEXT NOT NULL,
        daily_vote_root TEXT NOT NULL,
        receipt_cid TEXT,
        arweave_tx_id TEXT,
        zk_proof_cid TEXT,
        zk_proof_arweave_tx_id TEXT,
        topic_type TEXT NOT NULL,
        topic_key TEXT NOT NULL,
        top30_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_tallies_topic ON tallies (topic_type, topic_key, epoch_date);

      CREATE TABLE IF NOT EXISTS force_includes (
        tx_signature TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        app_id TEXT,
        arweave_tx_id TEXT,
        ipfs_cid TEXT,
        indexed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_force_includes_entity ON force_includes (kind, entity_id);

      CREATE TABLE IF NOT EXISTS reputation_snapshots (
        epoch_date TEXT NOT NULL,
        pool_hash TEXT NOT NULL,
        reputation_root TEXT NOT NULL,
        manifest_cid TEXT,
        arweave_tx_id TEXT,
        tx_signature TEXT,
        indexed_at TEXT NOT NULL,
        PRIMARY KEY (epoch_date, pool_hash)
      );

      CREATE TABLE IF NOT EXISTS tips (
        tx_signature TEXT PRIMARY KEY,
        comment_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        amount_micro_usdc INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tips_comment_id ON tips (comment_id);

      CREATE TABLE IF NOT EXISTS notes (
        note_id TEXT PRIMARY KEY,
        comment_id TEXT NOT NULL,
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notes_comment_id ON notes (comment_id);
    `);

    // M-23: Upgrade existing schema v2 databases in-place with indexed `votes.is_orphan`
    // and initialize O(1) `orphan_vote_count` meta counter.
    const voteCols = this.db
      .prepare("PRAGMA table_info(votes)")
      .all()
      .map((c) => c.name);
    if (!voteCols.includes("is_orphan")) {
      this.db.exec(`
        ALTER TABLE votes ADD COLUMN is_orphan INTEGER NOT NULL DEFAULT 0;
        UPDATE votes SET is_orphan = 1 WHERE NOT EXISTS (
          SELECT 1 FROM comments c WHERE c.comment_id = votes.comment_id
        );
      `);
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_votes_is_orphan_comment ON votes (comment_id) WHERE is_orphan = 1;",
    );

    const existingVer = this.db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get();
    if (!existingVer || existingVer.value !== SCHEMA_VERSION) {
      const existingOrphanCount = Number(
        this.db.prepare("SELECT COUNT(*) AS cnt FROM votes WHERE is_orphan = 1").get()?.cnt || 0,
      );
      if (existingOrphanCount > 0 || existingVer) {
        this.db
          .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('orphan_vote_count', ?)")
          .run(String(existingOrphanCount));
      }
      this.db
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)")
        .run(SCHEMA_VERSION);
    }
  }

  _prepareStatements() {
    this._stmts = {
      getMeta: this.db.prepare("SELECT value FROM meta WHERE key = ?"),
      setMeta: this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),
      delMeta: this.db.prepare("DELETE FROM meta WHERE key = ?"),

      getAllCursors: this.db.prepare("SELECT * FROM sync_cursors"),
      upsertCursor: this.db.prepare(`
        INSERT OR REPLACE INTO sync_cursors (
          addr, cursor, last_slot, pagination_slot, pagination_filter_slot, pagination_token
        ) VALUES (?, ?, ?, ?, ?, ?)
      `),
      deleteCursor: this.db.prepare("DELETE FROM sync_cursors WHERE addr = ?"),

      hasSeenTx: this.db.prepare("SELECT 1 AS found FROM seen_txs WHERE tx_sig = ?"),
      upsertSeenTx: this.db.prepare(
        "INSERT OR REPLACE INTO seen_txs (tx_sig, slot, ts) VALUES (?, ?, ?)",
      ),
      countSeenTxs: this.db.prepare("SELECT COUNT(*) AS cnt FROM seen_txs"),
      hasSeenTxBeforeSlot: this.db.prepare(
        "SELECT 1 AS found FROM seen_txs WHERE slot IS NOT NULL AND slot < ? LIMIT 1",
      ),
      deleteSeenTxsBeforeSlot: this.db.prepare(
        "DELETE FROM seen_txs WHERE slot IS NOT NULL AND slot < ?",
      ),
      deleteOldestSeenTxs: this.db.prepare(`
        DELETE FROM seen_txs WHERE tx_sig IN (
          SELECT tx_sig FROM seen_txs
          ORDER BY COALESCE(slot, -1) ASC, ts ASC
          LIMIT ?
        )
      `),

      getRetry: this.db.prepare("SELECT retries FROM tx_retries WHERE tx_sig = ?"),
      upsertRetry: this.db.prepare(
        "INSERT OR REPLACE INTO tx_retries (tx_sig, retries, updated_at) VALUES (?, ?, ?)",
      ),
      deleteRetry: this.db.prepare("DELETE FROM tx_retries WHERE tx_sig = ?"),
      countRetries: this.db.prepare("SELECT COUNT(*) AS cnt FROM tx_retries"),
      deleteOldestRetry: this.db.prepare(`
        DELETE FROM tx_retries WHERE tx_sig IN (
          SELECT tx_sig FROM tx_retries ORDER BY updated_at ASC LIMIT 1
        )
      `),

      upsertAnchor: this.db.prepare(`
        INSERT OR REPLACE INTO anchors (
          tx_signature, kind, app_id, merkle_root, arweave_tx_id, ipfs_cid, slot, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),

      upsertForceInclude: this.db.prepare(`
        INSERT OR REPLACE INTO force_includes (
          tx_signature, kind, entity_id, app_id, arweave_tx_id, ipfs_cid, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `),

      getComment: this.db.prepare("SELECT * FROM comments WHERE comment_id = ?"),
      hasComment: this.db.prepare("SELECT 1 AS found FROM comments WHERE comment_id = ?"),
      getVisibleByTarget: this.db.prepare(`
        SELECT * FROM comments
        WHERE target_hash = ? AND deleted = 0 AND hidden = 0
        ORDER BY created_at ASC
      `),
      getVisibleByTargetAndApp: this.db.prepare(`
        SELECT * FROM comments
        WHERE target_hash = ? AND app_id = ? AND deleted = 0 AND hidden = 0
        ORDER BY created_at ASC
      `),
      upsertComment: this.db.prepare(`
        INSERT OR REPLACE INTO comments (
          comment_id, app_id, target_hash, target_type, target_id,
          author_wallet, author_username, parent_id, body, body_format,
          cid, cid_hash, signature, nonce, client, signed_created_at, created_at,
          content_addressed, commitment_status, verified_on_chain,
          on_chain_batch_id, commit_tx_signature, manifest_cid, tree_id,
          leaf_index, leaf_hash, merkle_root, merkle_proof_json, arweave_tx_id,
          source, force_include_tx_sig, score, upvotes, downvotes,
          deleted, hidden, warned, deleted_at, delete_signature, moderation_action,
          author_humanity_tier, author_reputation, comment_kind, agent_did,
          has_active_stake, category_tag, canonical_extras_json
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?
        )
      `),
      updateCommentDeletion: this.db.prepare(`
        UPDATE comments
        SET deleted = 1, hidden = 1, deleted_at = ?, delete_signature = ?
        WHERE comment_id = ?
      `),
      updateCommentModeration: this.db.prepare(`
        UPDATE comments
        SET hidden = ?, warned = ?, moderation_action = ?
        WHERE comment_id = ?
      `),

      recomputeAllScores: this.db.prepare(`
        UPDATE comments
        SET
          upvotes = COALESCE((
            SELECT SUM(CASE WHEN v.value = 1 THEN 1 ELSE 0 END)
            FROM votes v
            WHERE v.comment_id = comments.comment_id
              AND v.voter != comments.author_wallet
              AND comments.cid_hash != ''
              AND v.comment_cid_hash = comments.cid_hash
          ), 0),
          downvotes = COALESCE((
            SELECT SUM(CASE WHEN v.value = -1 THEN 1 ELSE 0 END)
            FROM votes v
            WHERE v.comment_id = comments.comment_id
              AND v.voter != comments.author_wallet
              AND comments.cid_hash != ''
              AND v.comment_cid_hash = comments.cid_hash
          ), 0),
          score = 1 + COALESCE((
            SELECT SUM(CASE WHEN v.value = 1 THEN 1 WHEN v.value = -1 THEN -1 ELSE 0 END)
            FROM votes v
            WHERE v.comment_id = comments.comment_id
              AND v.voter != comments.author_wallet
              AND comments.cid_hash != ''
              AND v.comment_cid_hash = comments.cid_hash
          ), 0)
      `),
      recomputeScoreById: this.db.prepare(`
        UPDATE comments
        SET
          upvotes = COALESCE((
            SELECT SUM(CASE WHEN v.value = 1 THEN 1 ELSE 0 END)
            FROM votes v
            WHERE v.comment_id = comments.comment_id
              AND v.voter != comments.author_wallet
              AND comments.cid_hash != ''
              AND v.comment_cid_hash = comments.cid_hash
          ), 0),
          downvotes = COALESCE((
            SELECT SUM(CASE WHEN v.value = -1 THEN 1 ELSE 0 END)
            FROM votes v
            WHERE v.comment_id = comments.comment_id
              AND v.voter != comments.author_wallet
              AND comments.cid_hash != ''
              AND v.comment_cid_hash = comments.cid_hash
          ), 0),
          score = 1 + COALESCE((
            SELECT SUM(CASE WHEN v.value = 1 THEN 1 WHEN v.value = -1 THEN -1 ELSE 0 END)
            FROM votes v
            WHERE v.comment_id = comments.comment_id
              AND v.voter != comments.author_wallet
              AND comments.cid_hash != ''
              AND v.comment_cid_hash = comments.cid_hash
          ), 0)
        WHERE comment_id = ?
      `),

      getVote: this.db.prepare("SELECT * FROM votes WHERE vote_key = ?"),
      getVoteOrphanFlag: this.db.prepare("SELECT is_orphan FROM votes WHERE vote_key = ?"),
      upsertVote: this.db.prepare(`
        INSERT OR REPLACE INTO votes (
          vote_key, voter, comment_id, comment_cid_hash, value,
          created_at, nonce, client, signature, source, commit_tx_signature, arweave_tx_id, is_orphan
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      clearOrphanVotesForComment: this.db.prepare(`
        UPDATE votes SET is_orphan = 0 WHERE comment_id = ? AND is_orphan = 1
      `),
      countOrphanVotesExact: this.db.prepare(`
        SELECT COUNT(*) AS cnt FROM votes WHERE is_orphan = 1
      `),

      getDelete: this.db.prepare("SELECT * FROM deletes WHERE comment_id = ?"),
      upsertDelete: this.db.prepare(`
        INSERT OR REPLACE INTO deletes (
          comment_id, author, comment_cid_hash, created_at, nonce,
          client, signature, source, commit_tx_signature, arweave_tx_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),

      getModeration: this.db.prepare("SELECT * FROM moderations WHERE comment_id = ?"),
      upsertModeration: this.db.prepare(`
        INSERT OR REPLACE INTO moderations (
          comment_id, moderator, action, note_hash, created_at, nonce,
          client, signature, source, commit_tx_signature, arweave_tx_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),

      getBatch: this.db.prepare("SELECT * FROM batches WHERE merkle_root = ?"),
      upsertBatch: this.db.prepare(`
        INSERT OR REPLACE INTO batches (
          merkle_root, app_id, on_chain_batch_id, tree_id_hash,
          manifest_cid, arweave_tx_id, commit_tx_signature, leaf_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),

      upsertTally: this.db.prepare(`
        INSERT OR REPLACE INTO tallies (
          tx_signature, epoch_date, pool_hash, pool_hash_prefix, daily_vote_root,
          receipt_cid, arweave_tx_id, zk_proof_cid, zk_proof_arweave_tx_id,
          topic_type, topic_key, top30_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getTalliesByTopic: this.db.prepare(`
        SELECT * FROM tallies
        WHERE topic_type = ? AND topic_key = ?
        ORDER BY epoch_date ASC, tx_signature ASC
      `),

      countComments: this.db.prepare("SELECT COUNT(*) AS cnt FROM comments"),
      countVotes: this.db.prepare("SELECT COUNT(*) AS cnt FROM votes"),
      countBatches: this.db.prepare("SELECT COUNT(*) AS cnt FROM batches"),
      countTallies: this.db.prepare("SELECT COUNT(*) AS cnt FROM tallies"),
    };
  }

  transaction(fn) {
    if (this._txDepth > 0) {
      return fn();
    }
    let began = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      began = true;
      this._txDepth += 1;
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      if (began) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // ignore rollback error
        }
      }
      throw err;
    } finally {
      if (began) {
        this._txDepth -= 1;
      }
    }
  }

  getPragma(name) {
    if (typeof name !== "string" || !VALID_PRAGMA_NAME_RE.test(name)) {
      throw new Error(`Invalid PRAGMA name: ${String(name)}`);
    }
    return this.db.prepare(`PRAGMA ${name}`).get();
  }

  getMeta(key) {
    const row = this._stmts.getMeta.get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this._stmts.setMeta.run(key, value === null || value === undefined ? null : String(value));
    this.writeOps += 1;
  }

  loadSyncMetadata() {
    const cursors = {};
    const lastSlots = {};
    const paginationTokens = {};
    for (const row of this._stmts.getAllCursors.all()) {
      if (typeof row.cursor === "string" && row.cursor.length > 0) {
        cursors[row.addr] = row.cursor;
      }
      if (typeof row.last_slot === "number" && Number.isFinite(row.last_slot)) {
        lastSlots[row.addr] = row.last_slot;
      }
      if (typeof row.pagination_token === "string" && row.pagination_token.length > 0) {
        paginationTokens[row.addr] = {
          slot: row.pagination_slot ?? null,
          filterSlot: row.pagination_filter_slot ?? null,
          paginationToken: row.pagination_token,
        };
      }
    }
    return {
      version: Number(this.getMeta("version") || 1),
      lastSyncAt: this.getMeta("lastSyncAt"),
      cursors,
      lastSlots,
      paginationTokens,
    };
  }

  saveSyncMetadata({ cursors = {}, lastSlots = {}, paginationTokens = {}, lastSyncAt = null }) {
    this.transaction(() => {
      const allAddrs = new Set([
        ...Object.keys(cursors),
        ...Object.keys(lastSlots),
        ...Object.keys(paginationTokens),
      ]);
      const existingRows = this._stmts.getAllCursors.all();
      for (const row of existingRows) {
        if (!allAddrs.has(row.addr)) {
          this._stmts.deleteCursor.run(row.addr);
          this.writeOps += 1;
        }
      }
      for (const addr of allAddrs) {
        const cursor = Object.hasOwn(cursors, addr) ? cursors[addr] ?? null : null;
        const lastSlot =
          Object.hasOwn(lastSlots, addr) &&
          typeof lastSlots[addr] === "number" &&
          Number.isFinite(lastSlots[addr])
            ? lastSlots[addr]
            : null;
        const pag = Object.hasOwn(paginationTokens, addr) ? paginationTokens[addr] : null;
        const pagSlot =
          pag && typeof pag.slot === "number" && Number.isFinite(pag.slot) ? pag.slot : null;
        const pagFilterSlot =
          pag && typeof pag.filterSlot === "number" && Number.isFinite(pag.filterSlot)
            ? pag.filterSlot
            : null;
        const pagToken =
          pag && typeof pag.paginationToken === "string" && pag.paginationToken.length > 0
            ? pag.paginationToken
            : null;
        this._stmts.upsertCursor.run(addr, cursor, lastSlot, pagSlot, pagFilterSlot, pagToken);
        this.writeOps += 1;
      }
      if (lastSyncAt !== null && lastSyncAt !== undefined) {
        this.setMeta("lastSyncAt", lastSyncAt);
      }
    });
  }

  hasSeenTx(sig) {
    return Boolean(this._stmts.hasSeenTx.get(sig));
  }

  upsertSeenTx(sig, slot, ts) {
    const normalizedSlot = typeof slot === "number" && Number.isFinite(slot) ? slot : null;
    this._stmts.upsertSeenTx.run(sig, normalizedSlot, Number(ts) || Date.now());
    this.writeOps += 1;
  }

  pruneSeenTxs(cutoffSlot, maxEntries) {
    let removed = 0;
    if (Number.isFinite(cutoffSlot)) {
      if (this._stmts.hasSeenTxBeforeSlot.get(cutoffSlot)) {
        const res = this._stmts.deleteSeenTxsBeforeSlot.run(cutoffSlot);
        removed += Number(res.changes || 0);
        if (res.changes > 0) this.writeOps += 1;
      }
    }
    const total = Number(this._stmts.countSeenTxs.get()?.cnt || 0);
    if (total > maxEntries) {
      const excess = total - maxEntries;
      const res = this._stmts.deleteOldestSeenTxs.run(excess);
      removed += Number(res.changes || 0);
      if (res.changes > 0) this.writeOps += 1;
    }
    return removed;
  }

  getRetryCount(sig) {
    const row = this._stmts.getRetry.get(sig);
    return row ? Number(row.retries) : 0;
  }

  setRetryCount(sig, retries, maxRetryEntries = 5_000) {
    const existing = this._stmts.getRetry.get(sig);
    if (!existing) {
      const cnt = Number(this._stmts.countRetries.get()?.cnt || 0);
      if (cnt >= maxRetryEntries) {
        this._stmts.deleteOldestRetry.run();
        this.writeOps += 1;
      }
    }
    this._stmts.upsertRetry.run(sig, retries, Date.now());
    this.writeOps += 1;
  }

  deleteRetryCount(sig) {
    const res = this._stmts.deleteRetry.run(sig);
    if (res.changes > 0) this.writeOps += 1;
    return res.changes > 0;
  }

  recordAnchor({
    txSignature,
    kind,
    appId = null,
    merkleRoot = null,
    arweaveTxId = null,
    ipfsCid = null,
    slot = null,
  }) {
    if (!txSignature) return;
    this._stmts.upsertAnchor.run(
      txSignature,
      kind,
      appId ?? null,
      merkleRoot ?? null,
      arweaveTxId ?? null,
      ipfsCid ?? null,
      typeof slot === "number" && Number.isFinite(slot) ? slot : null,
      new Date().toISOString(),
    );
    this.writeOps += 1;
  }

  recordForceInclude({
    txSignature,
    kind,
    entityId,
    appId = null,
    arweaveTxId = null,
    ipfsCid = null,
  }) {
    if (!txSignature || !entityId) return;
    this._stmts.upsertForceInclude.run(
      txSignature,
      kind,
      entityId,
      appId ?? null,
      arweaveTxId ?? null,
      ipfsCid ?? null,
      new Date().toISOString(),
    );
    this.writeOps += 1;
  }

  getComment(id) {
    return rowToCommentRecord(this._stmts.getComment.get(id));
  }

  hasComment(id) {
    return Boolean(this._stmts.hasComment.get(id));
  }

  getVisibleCommentsByTarget(targetHash, appId) {
    const rows = appId
      ? this._stmts.getVisibleByTargetAndApp.all(targetHash, appId)
      : this._stmts.getVisibleByTarget.all(targetHash);
    return rows.map(rowToCommentRecord);
  }

  _getOrphanVoteCount() {
    const raw = this.getMeta("orphan_vote_count");
    if (raw === null) return 0;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  _adjustOrphanVoteCount(delta) {
    if (!delta) return;
    const next = Math.max(0, this._getOrphanVoteCount() + delta);
    this.setMeta("orphan_vote_count", String(next));
  }

  upsertComment(record) {
    const extras = record._canonicalExtras ?? null;
    this.transaction(() => {
      this._stmts.upsertComment.run(
        record.id,
        record.appId || "extension",
        record.targetHash,
        typeof record.targetType === "string" ? record.targetType : "url",
        typeof record.targetId === "string" ? record.targetId : "",
        record.authorWallet,
        record.authorUsername ?? null,
        record.parentId ?? null,
        record.body,
        typeof record.bodyFormat === "string" ? record.bodyFormat : "plain_text",
        record.cid || "",
        record.cidHash || "",
        record.signature,
        record.nonce,
        record.client,
        record.signedCreatedAt || record.createdAt,
        record.createdAt,
        record.contentAddressed ? 1 : 0,
        record.commitmentStatus || "indexed",
        record.verifiedOnChain ? 1 : 0,
        record.onChainBatchId ?? null,
        record.commitTxSignature ?? null,
        record.manifestCid ?? null,
        record.treeId ?? null,
        record.leafIndex ?? null,
        record.leafHash ?? null,
        record.merkleRoot ?? null,
        record.merkleProof ? JSON.stringify(record.merkleProof) : null,
        record.arweaveTxId ?? null,
        record.source || "solana_anchor",
        record.forceIncludeTxSig ?? null,
        Number(record.score ?? 1),
        Number(record.upvotes ?? 0),
        Number(record.downvotes ?? 0),
        record.deleted ? 1 : 0,
        record.hidden ? 1 : 0,
        record.warned ? 1 : 0,
        record.deletedAt ?? null,
        record.deleteSignature ?? null,
        record.moderationAction ?? null,
        Number(record.authorHumanityTier ?? 0),
        Number(record.authorReputation ?? 0),
        typeof record.commentKind === "string" ? record.commentKind : "human",
        record.agentDid ?? null,
        record.hasActiveStake ? 1 : 0,
        record.categoryTag ?? null,
        extras ? JSON.stringify(extras) : null,
      );
      this.writeOps += 1;
      const cleared = this._stmts.clearOrphanVotesForComment.run(record.id);
      if (cleared.changes > 0) {
        this._adjustOrphanVoteCount(-Number(cleared.changes));
      }
    });
  }

  markCommentDeleted(commentId, deletedAt, deleteSignature) {
    const res = this._stmts.updateCommentDeletion.run(
      deletedAt ?? null,
      deleteSignature ?? null,
      commentId,
    );
    if (res.changes > 0) this.writeOps += 1;
  }

  updateCommentModeration(commentId, hidden, warned, moderationAction) {
    const res = this._stmts.updateCommentModeration.run(
      hidden ? 1 : 0,
      warned ? 1 : 0,
      moderationAction ?? null,
      commentId,
    );
    if (res.changes > 0) this.writeOps += 1;
  }

  recomputeCommentScores(commentIds = null) {
    if (commentIds && commentIds.size > 0) {
      this.transaction(() => {
        for (const id of commentIds) {
          const res = this._stmts.recomputeScoreById.run(id);
          if (res.changes > 0) this.writeOps += 1;
        }
      });
      return;
    }
    const res = this._stmts.recomputeAllScores.run();
    if (res.changes > 0) this.writeOps += 1;
  }

  getVote(voteKey) {
    return rowToVoteRecord(this._stmts.getVote.get(voteKey));
  }

  upsertVote(voteKey, vote) {
    this.transaction(() => {
      const existing = this._stmts.getVoteOrphanFlag.get(voteKey);
      const prevIsOrphan = existing ? Number(existing.is_orphan) : 0;
      const nextIsOrphan = this.hasComment(vote.comment_id) ? 0 : 1;
      this._stmts.upsertVote.run(
        voteKey,
        vote.voter,
        vote.comment_id,
        vote.comment_cid_hash,
        Number(vote.value),
        vote.created_at,
        vote.nonce,
        vote.client,
        vote.signature,
        vote.source || "solana_anchor",
        vote.commitTxSignature ?? null,
        vote.arweaveTxId ?? null,
        nextIsOrphan,
      );
      this.writeOps += 1;
      const delta = nextIsOrphan - prevIsOrphan;
      if (delta !== 0) {
        this._adjustOrphanVoteCount(delta);
      }
    });
  }

  countOrphanVotesCapped(limit) {
    if (limit <= 0) return 0;
    return Math.min(limit, this._getOrphanVoteCount());
  }

  getDelete(commentId) {
    return rowToDeleteRecord(this._stmts.getDelete.get(commentId));
  }

  upsertDelete(commentId, del) {
    this._stmts.upsertDelete.run(
      commentId,
      del.author,
      del.comment_cid_hash,
      del.created_at,
      del.nonce,
      del.client,
      del.signature,
      del.source || "solana_action_batch",
      del.commitTxSignature ?? null,
      del.arweaveTxId ?? null,
    );
    this.writeOps += 1;
  }

  getModeration(commentId) {
    return rowToModerationRecord(this._stmts.getModeration.get(commentId));
  }

  upsertModeration(commentId, mod) {
    this._stmts.upsertModeration.run(
      commentId,
      mod.moderator,
      mod.action,
      mod.note_hash,
      mod.created_at,
      mod.nonce,
      mod.client,
      mod.signature,
      mod.source || "solana_action_batch",
      mod.commitTxSignature ?? null,
      mod.arweaveTxId ?? null,
    );
    this.writeOps += 1;
  }

  getBatch(merkleRoot) {
    return rowToBatchRecord(this._stmts.getBatch.get(merkleRoot));
  }

  upsertBatch(batch) {
    this._stmts.upsertBatch.run(
      batch.merkleRoot,
      batch.appId || "extension",
      String(batch.onChainBatchId || ""),
      batch.treeIdHash ?? null,
      batch.manifestCid ?? null,
      batch.arweaveTxId ?? null,
      batch.commitTxSignature ?? null,
      Number(batch.leafCount || 0),
    );
    this.writeOps += 1;
  }

  upsertTally(entry) {
    this._stmts.upsertTally.run(
      entry.txSignature,
      entry.epochDate,
      entry.poolHash,
      entry.poolHashPrefix || entry.poolHash.slice(0, 16),
      entry.dailyVoteRoot,
      entry.receiptCid ?? null,
      entry.arweaveTxId ?? null,
      entry.zkProofCid ?? null,
      entry.zkProofArweaveTxId ?? null,
      entry.topicType,
      entry.topicKey,
      JSON.stringify(Array.isArray(entry.top30) ? entry.top30 : []),
    );
    this.writeOps += 1;
  }

  getTalliesByTopic(topicType, topicKey) {
    return this._stmts.getTalliesByTopic.all(topicType, topicKey).map(rowToTallyRecord);
  }

  getCounts() {
    return {
      comments: Number(this._stmts.countComments.get()?.cnt || 0),
      votes: Number(this._stmts.countVotes.get()?.cnt || 0),
      batches: Number(this._stmts.countBatches.get()?.cnt || 0),
      receipts: Number(this._stmts.countTallies.get()?.cnt || 0),
    };
  }

  isEmpty() {
    const counts = this.getCounts();
    if (counts.comments > 0 || counts.votes > 0 || counts.batches > 0 || counts.receipts > 0) {
      return false;
    }
    if (Number(this._stmts.countSeenTxs.get()?.cnt || 0) > 0) return false;
    if (this._stmts.getAllCursors.all().length > 0) return false;
    return true;
  }

  migrateFromLegacyJsonIfEmpty(legacyJsonPath) {
    if (!legacyJsonPath || !fs.existsSync(legacyJsonPath)) {
      return { migrated: false, reason: "no_legacy_file" };
    }
    if (this.getMeta("migrated_from_json") || !this.isEmpty()) {
      return { migrated: false, reason: "db_not_empty" };
    }

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(legacyJsonPath, "utf8"));
    } catch (err) {
      console.warn(
        "[indexer] Failed to parse legacy indexer-state.json for SQLite migration:",
        err.message,
      );
      return { migrated: false, reason: "parse_error" };
    }

    if (!parsed || typeof parsed !== "object") {
      return { migrated: false, reason: "invalid_json" };
    }

    const stats = {
      comments: 0,
      votes: 0,
      deletes: 0,
      moderations: 0,
      batches: 0,
      receipts: 0,
      skipped: 0,
    };

    const isNonEmptyStr = (v) => typeof v === "string" && v.length > 0;

    try {
      this.transaction(() => {
        if (parsed.version !== undefined) {
          this.setMeta("version", String(parsed.version));
        }
        this.saveSyncMetadata({
          cursors: parsed.cursors && typeof parsed.cursors === "object" ? parsed.cursors : {},
          lastSlots: parsed.lastSlots && typeof parsed.lastSlots === "object" ? parsed.lastSlots : {},
          paginationTokens:
            parsed.paginationTokens && typeof parsed.paginationTokens === "object"
              ? parsed.paginationTokens
              : {},
          lastSyncAt: typeof parsed.lastSyncAt === "string" ? parsed.lastSyncAt : null,
        });

        if (parsed.seenTxs && typeof parsed.seenTxs === "object") {
          for (const [sig, entry] of Object.entries(parsed.seenTxs)) {
            if (!isNonEmptyStr(sig)) {
              stats.skipped += 1;
              continue;
            }
            try {
              const slot =
                entry && typeof entry === "object" && typeof entry.slot === "number"
                  ? entry.slot
                  : null;
              const ts =
                entry && typeof entry === "object" && typeof entry.ts === "number"
                  ? entry.ts
                  : typeof entry === "number"
                    ? entry
                    : Date.now();
              this.upsertSeenTx(sig, slot, ts);
            } catch (rowErr) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy seenTx ${sig}:`, rowErr.message);
            }
          }
        }

        if (parsed.retryCounts && typeof parsed.retryCounts === "object") {
          for (const [sig, count] of Object.entries(parsed.retryCounts)) {
            const n = Number(count);
            if (!isNonEmptyStr(sig) || !Number.isFinite(n) || n <= 0) {
              stats.skipped += 1;
              continue;
            }
            try {
              this.setRetryCount(sig, n);
            } catch (rowErr) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy retryCount ${sig}:`, rowErr.message);
            }
          }
        }

        if (parsed.batches && typeof parsed.batches === "object") {
          for (const [merkleRoot, batch] of Object.entries(parsed.batches)) {
            const resolvedRoot =
              batch && typeof batch === "object" && isNonEmptyStr(batch.merkleRoot)
                ? batch.merkleRoot
                : merkleRoot;
            if (!batch || typeof batch !== "object" || !isNonEmptyStr(resolvedRoot)) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy batch ${merkleRoot}`);
              continue;
            }
            try {
              const rec = { ...batch, merkleRoot: resolvedRoot };
              this.upsertBatch(rec);
              if (isNonEmptyStr(rec.commitTxSignature)) {
                this.recordAnchor({
                  txSignature: rec.commitTxSignature,
                  kind: "batch",
                  appId: rec.appId,
                  merkleRoot: rec.merkleRoot,
                  arweaveTxId: rec.arweaveTxId,
                  ipfsCid: rec.manifestCid,
                });
              }
              stats.batches += 1;
            } catch (rowErr) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy batch ${resolvedRoot}:`, rowErr.message);
            }
          }
        }

        if (parsed.comments && typeof parsed.comments === "object") {
          for (const [id, rawRecord] of Object.entries(parsed.comments)) {
            if (!rawRecord || typeof rawRecord !== "object") {
              stats.skipped += 1;
              continue;
            }
            const { object: legacyObj, ...compact } = rawRecord;
            const resolvedId = isNonEmptyStr(compact.id) ? compact.id : id;
            if (
              !isNonEmptyStr(resolvedId) ||
              !isNonEmptyStr(compact.targetHash) ||
              !isNonEmptyStr(compact.authorWallet) ||
              typeof compact.body !== "string" ||
              !isNonEmptyStr(compact.signature) ||
              !isNonEmptyStr(compact.nonce) ||
              !isNonEmptyStr(compact.client) ||
              !isNonEmptyStr(compact.createdAt)
            ) {
              stats.skipped += 1;
              console.warn(
                `[indexer] Skipping malformed legacy comment ${resolvedId || "(unknown)"}: missing required fields`,
              );
              continue;
            }
            try {
              const extras = legacyObj
                ? extractCanonicalExtras(legacyObj)
                : compact._canonicalExtras && typeof compact._canonicalExtras === "object"
                  ? compact._canonicalExtras
                  : null;
              const rec = { ...compact, id: resolvedId };
              if (extras) {
                rec._canonicalExtras = extras;
              }
              this.upsertComment(rec);
              if (isNonEmptyStr(rec.forceIncludeTxSig)) {
                this.recordForceInclude({
                  txSignature: rec.forceIncludeTxSig,
                  kind: "fc",
                  entityId: rec.id,
                  appId: rec.appId,
                  arweaveTxId: rec.arweaveTxId,
                  ipfsCid: rec.cid || null,
                });
              }
              stats.comments += 1;
            } catch (rowErr) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy comment ${resolvedId}:`, rowErr.message);
            }
          }
        }

        if (parsed.votes && typeof parsed.votes === "object") {
          for (const [voteKey, vote] of Object.entries(parsed.votes)) {
            if (
              !isNonEmptyStr(voteKey) ||
              !vote ||
              typeof vote !== "object" ||
              !isNonEmptyStr(vote.voter) ||
              !isNonEmptyStr(vote.comment_id) ||
              !isNonEmptyStr(vote.comment_cid_hash) ||
              !Number.isFinite(Number(vote.value)) ||
              !isNonEmptyStr(vote.created_at) ||
              !isNonEmptyStr(vote.nonce) ||
              !isNonEmptyStr(vote.client) ||
              !isNonEmptyStr(vote.signature)
            ) {
              stats.skipped += 1;
              console.warn(
                `[indexer] Skipping malformed legacy vote ${voteKey || "(unknown)"}: missing required fields`,
              );
              continue;
            }
            try {
              this.upsertVote(voteKey, vote);
              stats.votes += 1;
            } catch (rowErr) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy vote ${voteKey}:`, rowErr.message);
            }
          }
        }

        if (parsed.deletes && typeof parsed.deletes === "object") {
          for (const [commentId, del] of Object.entries(parsed.deletes)) {
            if (
              !isNonEmptyStr(commentId) ||
              !del ||
              typeof del !== "object" ||
              !isNonEmptyStr(del.author) ||
              !isNonEmptyStr(del.comment_cid_hash) ||
              !isNonEmptyStr(del.created_at) ||
              !isNonEmptyStr(del.nonce) ||
              !isNonEmptyStr(del.client) ||
              !isNonEmptyStr(del.signature)
            ) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy delete ${commentId || "(unknown)"}`);
              continue;
            }
            try {
              this.upsertDelete(commentId, del);
              stats.deletes += 1;
            } catch (rowErr) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy delete ${commentId}:`, rowErr.message);
            }
          }
        }

        if (parsed.moderations && typeof parsed.moderations === "object") {
          for (const [commentId, mod] of Object.entries(parsed.moderations)) {
            if (
              !isNonEmptyStr(commentId) ||
              !mod ||
              typeof mod !== "object" ||
              !isNonEmptyStr(mod.moderator) ||
              !isNonEmptyStr(mod.action) ||
              typeof mod.note_hash !== "string" ||
              !isNonEmptyStr(mod.created_at) ||
              !isNonEmptyStr(mod.nonce) ||
              !isNonEmptyStr(mod.client) ||
              !isNonEmptyStr(mod.signature)
            ) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy moderation ${commentId || "(unknown)"}`);
              continue;
            }
            try {
              this.upsertModeration(commentId, mod);
              stats.moderations += 1;
            } catch (rowErr) {
              stats.skipped += 1;
              console.warn(`[indexer] Skipping malformed legacy moderation ${commentId}:`, rowErr.message);
            }
          }
        }

        if (Array.isArray(parsed.receipts)) {
          for (const receipt of parsed.receipts) {
            if (
              !receipt ||
              typeof receipt !== "object" ||
              !isNonEmptyStr(receipt.txSignature) ||
              !isNonEmptyStr(receipt.epochDate) ||
              !isNonEmptyStr(receipt.poolHash) ||
              !isNonEmptyStr(receipt.dailyVoteRoot) ||
              !isNonEmptyStr(receipt.topicType) ||
              !isNonEmptyStr(receipt.topicKey)
            ) {
              stats.skipped += 1;
              console.warn(
                `[indexer] Skipping malformed legacy receipt ${receipt?.txSignature || "(unknown)"}`,
              );
              continue;
            }
            try {
              this.upsertTally(receipt);
              this.recordAnchor({
                txSignature: receipt.txSignature,
                kind: "tally",
                merkleRoot: receipt.dailyVoteRoot,
                arweaveTxId: receipt.arweaveTxId,
                ipfsCid: receipt.receiptCid,
              });
              stats.receipts += 1;
            } catch (rowErr) {
              stats.skipped += 1;
              console.warn(
                `[indexer] Skipping malformed legacy receipt ${receipt.txSignature}:`,
                rowErr.message,
              );
            }
          }
        }

        this.setMeta("migrated_from_json", new Date().toISOString());
      });
    } catch (err) {
      console.warn(
        "[indexer] Legacy JSON -> SQLite migration failed; continuing with clean DB:",
        err.message,
      );
      return { migrated: false, reason: "migration_error", error: err.message, stats };
    }

    // M-21: Truncate WAL right after bulk legacy migration so `-wal` doesn't stay bloated.
    this.checkpoint("TRUNCATE");

    // Safely archive legacy JSON file after atomic SQLite commit
    let backupPath = `${legacyJsonPath}.migrated`;
    if (fs.existsSync(backupPath)) {
      backupPath = `${legacyJsonPath}.migrated.${Date.now()}`;
    }
    try {
      fs.renameSync(legacyJsonPath, backupPath);
    } catch (err) {
      console.warn(
        `[indexer] Migrated legacy JSON to SQLite, but could not rename ${legacyJsonPath}:`,
        err.message,
      );
      backupPath = null;
    }

    return { migrated: true, backupPath, stats };
  }

  checkpoint(mode = "PASSIVE") {
    if (this._closed) return;
    const safeMode = VALID_CHECKPOINT_MODES.has(mode) ? mode : "PASSIVE";
    try {
      this.db.exec(`PRAGMA wal_checkpoint(${safeMode});`);
    } catch {
      // Ignore checkpoint errors if database is read-only or in-memory
    }
  }

  close() {
    if (this._closed) return;
    this.checkpoint("TRUNCATE");
    this._closed = true;
    this.db.close();
  }
}

export function openIndexerDb(dbPath, options = {}) {
  return new IndexerDb(dbPath, options);
}
