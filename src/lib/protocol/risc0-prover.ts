import crypto from "node:crypto";
import { prisma } from "@/lib/prisma";
import { apexHostCandidates, stripWww, targetUrlMatchesHost } from "@/lib/hostname";
import { computeTopicHash, type PrizePoolTopicType } from "@/lib/prize-pools/config";
import { uploadJsonToArweave } from "@/lib/protocol/arweave";
import { pinJsonObject } from "@/lib/protocol/ipfs";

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
  pool_topic_hash: number[];
  evm_bindings: Array<{
    solana_wallet: string;
    evm_address: number[];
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

function getProverBaseUrl(): string | null {
  const raw = (process.env.RISC0_PROVER_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (
      process.env.NODE_ENV === "production" &&
      /^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/i.test(parsed.hostname)
    ) {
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
    process.env.CRON_SECRET ||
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
  if (topicType !== "domain" && topicType !== "topic") {
    return null;
  }

  const normDomain = stripWww(topicKey);
  const domainCandidates = apexHostCandidates(normDomain);

  const rawComments = await prisma.protocolComment.findMany({
    where:
      topicType === "topic"
        ? {
            createdAt: { gte: since, lt: until },
            OR: [{ targetHash: topicKey }, { targetId: topicKey }],
          }
        : {
            createdAt: { gte: since, lt: until },
            OR: [
              { targetType: "domain", targetId: { in: domainCandidates } },
              {
                targetType: "url",
                targetId: { contains: normDomain, mode: "insensitive" },
              },
            ],
          },
    orderBy: { createdAt: "asc" },
    take: 500,
    select: {
      id: true,
      cid: true,
      cidHash: true,
      authorWallet: true,
      targetType: true,
      targetId: true,
      targetHash: true,
      parentId: true,
      body: true,
      createdAt: true,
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
    },
  });

  const matchingComments = rawComments.filter((c) => {
    if (topicType === "domain" && c.targetType === "url") {
      return targetUrlMatchesHost(c.targetId, normDomain);
    }
    return true;
  });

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

    comments.push({
      comment_id: c.id,
      cid: c.cid,
      cid_hash: c.cidHash,
      protocol: parsedCanonical?.protocol || "comment-protocol",
      schema: parsedCanonical?.schema || "comment.v1",
      author: c.authorWallet,
      target: {
        type: parsedCanonical?.target?.type || c.targetType,
        id: parsedCanonical?.target?.id || c.targetId,
      },
      target_hash: parsedCanonical?.target_hash || c.targetHash,
      parent: parsedCanonical?.parent !== undefined ? parsedCanonical.parent : c.parentId,
      body: c.body,
      created_at: parsedCanonical?.created_at || c.createdAt.toISOString(),
      nonce: c.nonce,
      client: c.client,
      signature: c.signature,
    });

    for (const v of c.votes) {
      if (!v.signedPayloadJson) continue;
      try {
        const parsed = JSON.parse(v.signedPayloadJson) as Partial<Risc0SignedVoteWitness>;
        if (
          parsed.voter &&
          parsed.comment_id &&
          parsed.comment_cid_hash &&
          typeof parsed.value === "number" &&
          parsed.signature
        ) {
          votes.push({
            protocol: parsed.protocol || "comment-protocol",
            schema: parsed.schema || "vote.v1",
            voter: parsed.voter,
            comment_id: parsed.comment_id,
            comment_cid_hash: parsed.comment_cid_hash,
            value: parsed.value,
            created_at: parsed.created_at || c.createdAt.toISOString(),
            nonce: parsed.nonce || "",
            client: parsed.client || "web",
            signature: parsed.signature,
          });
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
          parsed.signature
        ) {
          deletes.push({
            protocol: parsed.protocol || "comment-protocol",
            schema: parsed.schema || "delete.v1",
            author: parsed.author,
            comment_id: parsed.comment_id,
            comment_cid_hash: parsed.comment_cid_hash,
            created_at: parsed.created_at || c.createdAt.toISOString(),
            nonce: parsed.nonce || "",
            client: parsed.client || "web",
            signature: parsed.signature,
          });
        }
      } catch {
        /* skip malformed delete payload */
      }
    }
  }

  const topicHashBuf = computeTopicHash(topicType, topicKey);
  return {
    epoch_date: epochDate,
    pool_topic_hash: Array.from(topicHashBuf),
    evm_bindings: [],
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
        !r.seal ||
        !r.imageId ||
        !r.journalHex ||
        !r.journalHash
      ) {
        throw new Error("Invalid receipt payload returned by comment-protocol-risc0-prover");
      }

      // Sanity-check journalHash locally before pinning
      const computedHash = crypto
        .createHash("sha256")
        .update(Buffer.from(r.journalHex, "hex"))
        .digest("hex");
      if (computedHash !== r.journalHash) {
        throw new Error("Prover journalHash mismatch against journalHex");
      }

      const proofArtifact = {
        version: 1,
        schema: "comment-protocol-risc0-proof.v1",
        system: "risc0",
        proofMode: r.proofMode || "stark",
        imageId: r.imageId,
        epochDate: r.epochDate || witness.epoch_date,
        dailyVoteRoot: r.dailyVoteRoot || "",
        winnerCount: r.winnerCount ?? 0,
        journalHash: r.journalHash,
        claimDigest: r.claimDigest || r.journalHash,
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
        proofMode: r.proofMode || "stark",
        journalHash: r.journalHash,
        claimDigest: r.claimDigest || r.journalHash,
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
