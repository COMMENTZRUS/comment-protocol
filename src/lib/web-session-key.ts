"use client";

import bs58 from "bs58";
import nacl from "tweetnacl";

const STORAGE_KEY = "cp_web_delegated_session_v1";
const inFlightByOwner = new Map<string, Promise<WebDelegatedSession | null>>();

function isSessionExpiryValid(expiresAt: string): boolean {
  const expMs = Date.parse(expiresAt);
  return Number.isFinite(expMs) && expMs > Date.now() + 60_000;
}

export type WebDelegatedSession = {
  ownerId: string;
  sessionToken: string;
  expiresAt: string;
  pubkey: string;
  secretKeyBase64: string;
};

export type SignedWebVoteV1 = {
  protocol: "comment-protocol";
  schema: "vote.v1";
  voter: string;
  comment_id: string;
  comment_cid_hash: string;
  value: 1 | -1 | 0;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function loadCachedSession(expectedOwnerId: string): WebDelegatedSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WebDelegatedSession>;
    if (
      typeof parsed.ownerId !== "string" ||
      parsed.ownerId !== expectedOwnerId ||
      typeof parsed.sessionToken !== "string" ||
      typeof parsed.pubkey !== "string" ||
      typeof parsed.secretKeyBase64 !== "string" ||
      typeof parsed.expiresAt !== "string"
    ) {
      window.sessionStorage.removeItem(STORAGE_KEY);
      return null;
    }
    if (!isSessionExpiryValid(parsed.expiresAt)) {
      window.sessionStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return parsed as WebDelegatedSession;
  } catch {
    return null;
  }
}

export function clearWebDelegatedSession(): void {
  inFlightByOwner.clear();
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Generates an ephemeral Ed25519 keypair once per browser session (bound to `ownerId`)
 * and registers it with the authenticated Privy user via `/api/v1/extension/session`,
 * enabling 1-click cryptographically signed votes & actions with zero wallet popups.
 */
export async function getOrCreateWebDelegatedSession(
  getAccessToken: () => Promise<string | null>,
  ownerId: string,
): Promise<WebDelegatedSession | null> {
  if (!ownerId) return null;
  const cached = loadCachedSession(ownerId);
  if (cached) return cached;

  const existing = inFlightByOwner.get(ownerId);
  if (existing) return existing;

  const task = (async (): Promise<WebDelegatedSession | null> => {
    const privyToken = await getAccessToken().catch(() => null);
    if (!privyToken) return null;

    const kp = nacl.sign.keyPair();
    const pubkey = bs58.encode(kp.publicKey);
    const secretKeyBase64 = bytesToBase64(kp.secretKey);

    const popTimestamp = new Date().toISOString();
    const popNonce = generateNonce();
    const popMessage = [
      "COMMENT_PROTOCOL_EXT_SESSION_V1",
      pubkey,
      ownerId,
      popTimestamp,
      popNonce,
    ].join("\n");
    const popSignature = bs58.encode(
      nacl.sign.detached(new TextEncoder().encode(popMessage), kp.secretKey)
    );

    try {
      const res = await fetch("/api/v1/extension/session", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${privyToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          extPubkey: pubkey,
          popSignature,
          popTimestamp,
          popNonce,
          popSubject: ownerId,
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        sessionToken?: string;
        expiresAt?: string;
      };
      if (
        !data.sessionToken ||
        !data.expiresAt ||
        !isSessionExpiryValid(data.expiresAt)
      ) {
        return null;
      }
      const session: WebDelegatedSession = {
        ownerId,
        sessionToken: data.sessionToken,
        expiresAt: data.expiresAt,
        pubkey,
        secretKeyBase64,
      };
      try {
        window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
      } catch {
        /* ignore private mode quota */
      }
      return session;
    } catch {
      return null;
    }
  })();

  inFlightByOwner.set(ownerId, task);
  try {
    return await task;
  } finally {
    if (inFlightByOwner.get(ownerId) === task) {
      inFlightByOwner.delete(ownerId);
    }
  }
}

export function signWebVotePayload(input: {
  session: WebDelegatedSession;
  commentId: string;
  commentCidHash: string;
  value: 1 | -1 | 0;
  client?: string;
}): SignedWebVoteV1 {
  const created_at = new Date().toISOString();
  const nonce = generateNonce();
  const client = input.client ?? "commentprotocol-web";

  const message = [
    "COMMENT_PROTOCOL_VOTE_V1",
    "vote.v1",
    input.session.pubkey,
    input.commentId,
    input.commentCidHash,
    String(input.value),
    created_at,
    nonce,
    client,
  ].join("\n");

  const secretKey = base64ToBytes(input.session.secretKeyBase64);
  const sig = nacl.sign.detached(new TextEncoder().encode(message), secretKey);

  return {
    protocol: "comment-protocol",
    schema: "vote.v1",
    voter: input.session.pubkey,
    comment_id: input.commentId,
    comment_cid_hash: input.commentCidHash,
    value: input.value,
    created_at,
    nonce,
    client,
    signature: bs58.encode(sig),
  };
}
