import crypto from "node:crypto";
import net from "node:net";
import { prisma } from "@/lib/prisma";
import { apexHostCandidates, stripWww, targetUrlMatchesHost } from "@/lib/hostname";
import {
  computeTopicHash,
  normalizeTopicKey,
  type PrizePoolTopicType,
} from "@/lib/prize-pools/config";
import { uploadJsonToArweave } from "@/lib/protocol/arweave";
import {
  parseStrictRfc3339Utc,
  verifySignedDelete,
  verifySignedVote,
  type CanonicalDeleteV1,
  type CanonicalVoteV1,
} from "@/lib/protocol/canonical-action";
import { categoryTagFromTargetId, resolveTopNewsBoardInfo } from "@/lib/protocol/category";
import { pinJsonObject } from "@/lib/protocol/ipfs";
import { verifyCommentSignature } from "@/lib/protocol/signature";
import { sha256Hex } from "@/lib/protocol/target";

export type Risc0SignedCommentWitness = {
  comment_id: string;
  cid: string;
  cid_hash: string;
  protocol: string;
  schema: string;
  author: string;
  target: { type: string; id: string };
  target_hash: string;
  parent: string | null;
  body: string;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

export type Risc0SignedVoteWitness = {
  protocol: string;
  schema: string;
  voter: string;
  comment_id: string;
  comment_cid_hash: string;
  value: number;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

export type Risc0SignedDeleteWitness = {
  protocol: string;
  schema: string;
  author: string;
  comment_id: string;
  comment_cid_hash: string;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

export type Risc0TallyWitness = {
  epoch_date: string;
  pool_topic_type: "domain" | "topic" | "board";
  pool_topic_key: string;
  pool_topic_hash: number[];
  evm_bindings: Array<{
    solana_wallet: string;
    evm_address: number[];
    signature: string;
  }>;
  session_delegations: Array<{
    owner_wallet: string;
    session_pubkey: string;
    expires_at: string;
    signature: string;
  }>;
  comments: Risc0SignedCommentWitness[];
  votes: Risc0SignedVoteWitness[];
  deletes: Risc0SignedDeleteWitness[];
};

export type Risc0AnchoredProofSummary = {
  proofCid: string;
  proofArweaveTxId: string | null;
  imageId: string;
  proofMode: string;
  journalHash: string;
  claimDigest: string;
  dailyVoteRoot: string;
  winnerCount: number;
  provingMs: number;
};

export type Risc0VerifyResult = {
  verified: boolean;
  reason: string;
  imageId?: string;
  journalHash?: string;
  dailyVoteRoot?: string;
  epochDate?: string;
  winnerCount?: number;
};

const HEX_EVEN_RE = /^[a-f0-9]+$/i;
const HEX_64_RE = /^[a-f0-9]{64}$/i;

function isBlockedPrivateOrLoopbackHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!clean) return true;
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean === "metadata.google.internal"
  ) {
    return true;
  }

  const ipVersion = net.isIP(clean);
  if (ipVersion === 6) {
    // Block all IPv6 literals (loopback ::1, link-local fe80::/10, ULA fc00::/7, IPv4-mapped ::ffff:*)
    return true;
  }
  if (ipVersion === 4) {
    const parts = clean.split(".").map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 shared/CGNAT
    if (a >= 224) return true; // multicast / reserved
  }
  return false;
}

function getProverBaseUrl(): string | null {
  const raw = (process.env.RISC0_PROVER_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return null;
    const isProd = process.env.NODE_ENV === "production";
    if (isProd) {
      if (parsed.protocol !== "https:") return null;
    } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (isBlockedPrivateOrLoopbackHost(parsed.hostname)) {
      return null;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function getProverAuthToken(): string {
  return (
    process.env.RISC0_PROVER_API_KEY ||
    process.env.RISC0_PROVER_TOKEN ||
    ""
  ).trim();
}

export function isRisc0ProverConfigured(): boolean {
  return Boolean(getProverBaseUrl());
}

function buildProverHeaders(): Record<string, string> {
  const token = getProverAuthToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers["x-comment-protocol-prover-token"] = token;
  }
  return headers;
}

/**
 * Builds the exact `TallyWitness` expected by `contracts/zk-tally/methods/guest/src/main.rs`
 * from an epoch's signed `ProtocolComment`, signed `ProtocolCommentVote`, and signed author deletes.
 * Returns `null` if there are no signed protocol comments in the window.
 */
export async function buildPoolTallyWitness(params: {
  epochDate: string;
  topicType: PrizePoolTopicType;
  topicKey: string;
  since: Date;
  until: Date;
}): Promise<Risc0TallyWitness | null> {
  const { epochDate, topicType, topicKey, since, until } = params;
  if (topicType !== "domain" && topicType !== "topic" && topicType !== "board") {
    return null;
  }

  let normalizedScopeKey = normalizeTopicKey(topicType, topicKey);
  if (!normalizedScopeKey) return null;

  let boardInfo: ReturnType<typeof resolveTopNewsBoardInfo> = null;
  if (topicType === "board") {
    if (!normalizedScopeKey.startsWith("topnews:")) {
      return null;
    }
    boardInfo = resolveTopNewsBoardInfo(normalizedScopeKey.slice("topnews:".length));
    if (!boardInfo) {
      return null;
    }
    normalizedScopeKey = `topnews:${boardInfo.slug}`;
  } else if (topicType === "domain") {
    normalizedScopeKey = stripWww(normalizedScopeKey);
  }

  const normDomain = stripWww(normalizedScopeKey);
  const domainCandidates = apexHostCandidates(normDomain);

  const witnessSelect = {
    id: true,
    cid: true,
    cidHash: true,
    authorWallet: true,
    targetType: true,
    targetId: true,
    targetHash: true,
    parentId: true,
    categoryTag: true,
    body: true,
    bodyFormat: true,
    createdAt: true,
    signedCreatedAt: true,
    nonce: true,
    client: true,
    signature: true,
    deletePayloadJson: true,
    votes: {
      where: {
        signedPayloadJson: { not: null },
      },
      select: {
        signedPayloadJson: true,
      },
    },
  } as const;

  // Exclude admin-hidden spam while retaining author-deleted comments with signed delete tombstones
  // so the ZK guest can still verify tombstones deterministically (M-5).
  const visibilityWhere = {
    OR: [{ hidden: false }, { deletePayloadJson: { not: null } }],
  };

  const boardPathFilters = boardInfo
    ? [
        { targetId: { contains: `${boardInfo.pathPrefix}/`, mode: "insensitive" as const } },
        ...(boardInfo.legacyPathPrefixes ?? []).map((p) => ({
          targetId: { contains: `${p}/`, mode: "insensitive" as const },
        })),
      ]
    : [];

  const whereClause =
    topicType === "board" && boardInfo
      ? {
          AND: [
            visibilityWhere,
            {
              appId: "topnews",
              createdAt: { gte: since, lt: until },
              OR: [
                { categoryTag: { equals: boardInfo.categoryTag, mode: "insensitive" as const } },
                ...boardPathFilters,
              ],
            },
          ],
        }
      : topicType === "topic"
        ? {
            AND: [
              visibilityWhere,
              {
                createdAt: { gte: since, lt: until },
                OR: [{ targetHash: normalizedScopeKey }, { targetId: normalizedScopeKey }],
              },
            ],
          }
        : {
            AND: [
              visibilityWhere,
              {
                createdAt: { gte: since, lt: until },
                OR: [
                  { targetType: "domain", targetId: { in: domainCandidates } },
                  ...domainCandidates.map((host) => ({
                    targetType: "url",
                    targetId: { contains: `://${host}`, mode: "insensitive" as const },
                  })),
                ],
              },
            ],
          };

  const PAGE_SIZE = 500;
  const MAX_SCANNED = 10_000;
  type WitnessCommentRow = Awaited<
    ReturnType<typeof prisma.protocolComment.findMany<{ select: typeof witnessSelect }>>
  >[number];

  const matchingComments: WitnessCommentRow[] = [];
  let cursorId: string | undefined;
  let scanned = 0;

  while (scanned < MAX_SCANNED) {
    const rawBatch = await prisma.protocolComment.findMany({
      where: whereClause,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: PAGE_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      select: witnessSelect,
    });
    if (rawBatch.length === 0) break;
    scanned += rawBatch.length;
    for (const c of rawBatch) {
      if (topicType === "domain" && c.targetType === "url") {
        if (!targetUrlMatchesHost(c.targetId, normDomain)) continue;
      }
      if (topicType === "board" && boardInfo) {
        if (c.targetType !== "url") continue;
        const urlCategory = categoryTagFromTargetId(c.targetId);
        if (!urlCategory || urlCategory.toLowerCase() !== boardInfo.categoryTag.toLowerCase()) {
          continue;
        }
      }
      matchingComments.push(c);
    }
    if (rawBatch.length < PAGE_SIZE) break;
    cursorId = rawBatch[rawBatch.length - 1].id;
  }

  if (scanned >= MAX_SCANNED) {
    console.warn(
      `[risc0-prover] Witness scan hit MAX_SCANNED=${MAX_SCANNED} for ${topicType}:${normalizedScopeKey} (${epochDate}); epoch may be truncated.`,
    );
  }

  if (matchingComments.length === 0) {
    return null;
  }

  // Hydrate exact original signed canonical fields (created_at / parent) from ProtocolIpfsBlob when cached
  const cids = matchingComments.map((c) => c.cid).filter(Boolean);
  const blobs =
    cids.length > 0
      ? await prisma.protocolIpfsBlob.findMany({
          where: { cid: { in: cids } },
          select: { cid: true, json: true },
        })
      : [];
  const blobByCid = new Map(blobs.map((b) => [b.cid, b.json]));

  const comments: Risc0SignedCommentWitness[] = [];
  const votes: Risc0SignedVoteWitness[] = [];
  const deletes: Risc0SignedDeleteWitness[] = [];

  type ParsedCanonicalBlob = {
    protocol?: string;
    schema?: string;
    parent?: string | null;
    created_at?: string;
    target?: { type?: string; id?: string };
    target_hash?: string;
  };

  const sinceMs = since.getTime();
  const untilMs = until.getTime();

  for (const c of matchingComments) {
    let parsedCanonical: ParsedCanonicalBlob | null = null;
    const rawBlob = blobByCid.get(c.cid);
    if (rawBlob) {
      try {
        parsedCanonical = JSON.parse(rawBlob) as ParsedCanonicalBlob;
      } catch {
        parsedCanonical = null;
      }
    }

    const signedCreatedAt =
      parsedCanonical?.created_at || c.signedCreatedAt || c.createdAt.toISOString();
    const parsedCommentTs = parseStrictRfc3339Utc(signedCreatedAt);
    if (
      !parsedCommentTs ||
      parsedCommentTs.epochMs < sinceMs ||
      parsedCommentTs.epochMs >= untilMs
    ) {
      continue;
    }

    const witnessTarget = {
      type: parsedCanonical?.target?.type || c.targetType,
      id: parsedCanonical?.target?.id || c.targetId,
    };
    const witnessTargetHash = parsedCanonical?.target_hash || c.targetHash;
    // Defensively skip legacy rows whose target_hash, cid_hash, or Ed25519 signature would fail guest verify_strict
    if (
      sha256Hex(`${witnessTarget.type}:${witnessTarget.id}`) !== witnessTargetHash ||
      sha256Hex(c.cid) !== c.cidHash
    ) {
      continue;
    }

    const witnessComment: Risc0SignedCommentWitness = {
      comment_id: c.id,
      cid: c.cid,
      cid_hash: c.cidHash,
      protocol: parsedCanonical?.protocol || "comment-protocol",
      schema: parsedCanonical?.schema || "comment.v1",
      author: c.authorWallet,
      target: witnessTarget,
      target_hash: witnessTargetHash,
      parent: parsedCanonical?.parent !== undefined ? parsedCanonical.parent : c.parentId,
      body: c.body,
      created_at: signedCreatedAt,
      nonce: c.nonce,
      client: c.client,
      signature: c.signature,
    };

    if (
      !verifyCommentSignature({
        protocol: "comment-protocol",
        schema: "comment.v1",
        author: witnessComment.author,
        target: witnessComment.target as { type: "url"; id: string },
        target_hash: witnessComment.target_hash,
        parent: witnessComment.parent,
        body: witnessComment.body,
        body_format: (c.bodyFormat as "plain_text" | "markdown" | "limited_markdown") || "plain_text",
        created_at: witnessComment.created_at,
        nonce: witnessComment.nonce,
        client: witnessComment.client,
        signature: witnessComment.signature,
      })
    ) {
      continue;
    }

    comments.push(witnessComment);

    for (const v of c.votes) {
      if (!v.signedPayloadJson) continue;
      try {
        const parsed = JSON.parse(v.signedPayloadJson) as Partial<Risc0SignedVoteWitness>;
        if (
          parsed.voter &&
          parsed.comment_id &&
          parsed.comment_cid_hash &&
          (parsed.value === 1 || parsed.value === -1 || parsed.value === 0) &&
          typeof parsed.created_at === "string" &&
          parsed.signature
        ) {
          const parsedVoteTs = parseStrictRfc3339Utc(parsed.created_at);
          if (!parsedVoteTs || parsedVoteTs.epochMs >= untilMs) continue;
          const voteWitness: Risc0SignedVoteWitness = {
            protocol: parsed.protocol || "comment-protocol",
            schema: parsed.schema || "vote.v1",
            voter: parsed.voter,
            comment_id: parsed.comment_id,
            comment_cid_hash: parsed.comment_cid_hash,
            value: parsed.value,
            created_at: parsed.created_at,
            nonce: parsed.nonce || "",
            client: parsed.client || "web",
            signature: parsed.signature,
          };
          if (verifySignedVote(voteWitness as CanonicalVoteV1)) {
            votes.push(voteWitness);
          }
        }
      } catch {
        /* skip malformed legacy vote payload */
      }
    }

    if (c.deletePayloadJson) {
      try {
        const parsed = JSON.parse(c.deletePayloadJson) as Partial<Risc0SignedDeleteWitness>;
        if (
          parsed.author &&
          parsed.comment_id &&
          parsed.comment_cid_hash &&
          typeof parsed.created_at === "string" &&
          parsed.signature
        ) {
          const parsedDelTs = parseStrictRfc3339Utc(parsed.created_at);
          if (!parsedDelTs || parsedDelTs.epochMs >= untilMs) continue;
          const deleteWitness: Risc0SignedDeleteWitness = {
            protocol: parsed.protocol || "comment-protocol",
            schema: parsed.schema || "delete.v1",
            author: parsed.author,
            comment_id: parsed.comment_id,
            comment_cid_hash: parsed.comment_cid_hash,
            created_at: parsed.created_at,
            nonce: parsed.nonce || "",
            client: parsed.client || "web",
            signature: parsed.signature,
          };
          if (verifySignedDelete(deleteWitness as CanonicalDeleteV1)) {
            deletes.push(deleteWitness);
          }
        }
      } catch {
        /* skip malformed delete payload */
      }
    }
  }

  if (comments.length === 0) {
    return null;
  }

  const topicHashBuf = computeTopicHash(topicType, normalizedScopeKey);
  return {
    epoch_date: epochDate,
    pool_topic_type: topicType,
    pool_topic_key: normalizedScopeKey,
    pool_topic_hash: Array.from(topicHashBuf),
    evm_bindings: [],
    session_delegations: [],
    comments,
    votes,
    deletes,
  };
}

/**
 * Calls the self-hosted Railway `comment-protocol-risc0-prover` HTTP service (`POST /prove`),
 * pins the full cryptographic RISC Zero receipt to IPFS, and returns the compact proof summary
 * for inclusion in the Option 3 Daily Tally Receipt & Solana Memo v2 anchor.
 */
export async function proveDailyTallyViaRailway(
  witness: Risc0TallyWitness,
): Promise<Risc0AnchoredProofSummary | null> {
  const baseUrl = getProverBaseUrl();
  if (!baseUrl) return null;

  const timeoutMs = Math.max(
    15_000,
    Number(process.env.RISC0_PROVER_TIMEOUT_MS || 180_000) || 180_000,
  );
  const maxAttempts = Math.max(
    1,
    Math.min(3, Number(process.env.RISC0_PROVER_MAX_ATTEMPTS || 2) || 2),
  );

  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetch(`${baseUrl}/prove`, {
        method: "POST",
        headers: buildProverHeaders(),
        body: JSON.stringify({ witness }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`RISC Zero prover HTTP ${res.status}: ${errText.slice(0, 200)}`);
      }

      const data = (await res.json()) as {
        ok?: boolean;
        provingMs?: number;
        receipt?: {
          system?: string;
          proofMode?: string;
          imageId?: string;
          journalHex?: string;
          journalHash?: string;
          claimDigest?: string;
          seal?: string;
          dailyVoteRoot?: string;
          epochDate?: string;
          winnerCount?: number;
        };
      };

      const r = data?.receipt;
      if (
        !data?.ok ||
        !r ||
        r.system !== "risc0" ||
        typeof r.seal !== "string" ||
        !r.seal ||
        typeof r.imageId !== "string" ||
        !r.imageId ||
        typeof r.journalHex !== "string" ||
        typeof r.journalHash !== "string" ||
        !HEX_64_RE.test(r.journalHash)
      ) {
        throw new Error("Invalid receipt payload returned by comment-protocol-risc0-prover");
      }

      if (
        r.journalHex.length === 0 ||
        r.journalHex.length % 2 !== 0 ||
        !HEX_EVEN_RE.test(r.journalHex)
      ) {
        throw new Error("Invalid journalHex format returned by comment-protocol-risc0-prover");
      }

      const proofMode = (r.proofMode || "stark").trim().toLowerCase();
      if (process.env.NODE_ENV === "production" && proofMode === "dev") {
        throw new Error("Refusing dev-mode RISC Zero proof in production");
      }

      const expectedImageId = process.env.RISC0_EXPECTED_IMAGE_ID?.trim();
      if (
        expectedImageId &&
        r.imageId.trim().toLowerCase() !== expectedImageId.toLowerCase()
      ) {
        throw new Error(
          `RISC Zero imageId mismatch: expected=${expectedImageId} got=${r.imageId}`,
        );
      }

      // Sanity-check journalHash locally before pinning
      const computedHash = crypto
        .createHash("sha256")
        .update(Buffer.from(r.journalHex, "hex"))
        .digest("hex");
      if (computedHash !== r.journalHash.toLowerCase()) {
        throw new Error("Prover journalHash mismatch against journalHex");
      }

      const proofArtifact = {
        version: 1,
        schema: "comment-protocol-risc0-proof.v1",
        system: "risc0",
        proofMode,
        imageId: r.imageId,
        epochDate: r.epochDate || witness.epoch_date,
        dailyVoteRoot: r.dailyVoteRoot || "",
        winnerCount: r.winnerCount ?? 0,
        journalHash: r.journalHash.toLowerCase(),
        claimDigest: r.claimDigest || r.journalHash.toLowerCase(),
        journalHex: r.journalHex,
        seal: r.seal,
        provingMs: data.provingMs ?? 0,
      };

      const [{ cid: proofCid }, proofArweave] = await Promise.all([
        pinJsonObject("comment-protocol-risc0-proof.v1", proofArtifact),
        uploadJsonToArweave("comment-protocol-risc0-proof.v1", proofArtifact, [
          { name: "Epoch-Date", value: proofArtifact.epochDate },
          { name: "Image-Id", value: proofArtifact.imageId },
          { name: "Journal-Hash", value: proofArtifact.journalHash },
        ]),
      ]);

      return {
        proofCid,
        proofArweaveTxId: proofArweave?.arweaveTxId ?? null,
        imageId: r.imageId,
        proofMode,
        journalHash: r.journalHash.toLowerCase(),
        claimDigest: r.claimDigest || r.journalHash.toLowerCase(),
        dailyVoteRoot: r.dailyVoteRoot || "",
        winnerCount: r.winnerCount ?? 0,
        provingMs: data.provingMs ?? 0,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
      }
    }
  }

  console.error("[risc0-prover] Daily tally proof failed (continuing Option 3 anchor):", lastErr);
  return null;
}

/**
 * Cryptographically verifies a RISC Zero receipt seal against the Railway prover's `/verify` endpoint.
 */
export async function verifyDailyTallyProofViaRailway(params: {
  seal: string;
  journalHex?: string;
  imageId?: string;
}): Promise<Risc0VerifyResult> {
  const baseUrl = getProverBaseUrl();
  if (!baseUrl) {
    return {
      verified: false,
      reason: "risc0_prover_not_configured",
    };
  }

  try {
    const res = await fetch(`${baseUrl}/verify`, {
      method: "POST",
      headers: buildProverHeaders(),
      body: JSON.stringify({
        seal: params.seal,
        ...(params.journalHex ? { journalHex: params.journalHex } : {}),
        ...(params.imageId ? { imageId: params.imageId } : {}),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      return {
        verified: false,
        reason: `prover_verify_http_${res.status}`,
      };
    }

    const data = (await res.json()) as Risc0VerifyResult;
    return {
      verified: Boolean(data.verified),
      reason: data.reason || (data.verified ? "risc0_crypto_verified" : "rejected"),
      imageId: data.imageId,
      journalHash: data.journalHash,
      dailyVoteRoot: data.dailyVoteRoot,
      epochDate: data.epochDate,
      winnerCount: data.winnerCount,
    };
  } catch (err) {
    return {
      verified: false,
      reason: err instanceof Error ? err.message : "prover_verify_failed",
    };
  }
}
