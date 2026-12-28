import { PublicKey } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import { createSolanaConnection, defaultRpcUrl } from "@/lib/protocol/rpc";

const DAS_RPC_TIMEOUT_MS = 6_000;
const MAX_DAS_COLLECTION_COUNT = 1_000;

export type ThreadGateResult = {
  allowed: boolean;
  reason?: string;
  /** True when denial was caused by a transient RPC/DAS outage so force-include retries instead of skipping permanently (M-V4-03). */
  transient?: boolean;
  gate?: {
    minHumanityTier: number;
    minReputation: number;
    requiredTokenMint: string | null;
    minTokenBalance: string | null;
  };
};

type DasAssetGrouping = {
  group_key?: string;
  group_value?: string;
  verified?: boolean;
};

type DasAssetItem = {
  id?: string;
  burnt?: boolean;
  ownership?: {
    owner?: string;
  };
  grouping?: DasAssetGrouping[];
};

type DasSearchAssetsResponse = {
  result?: {
    items?: DasAssetItem[];
    total?: number;
  };
  error?: { code?: number; message?: string };
};

function canonicalizeSolanaPubkey(raw: string): string | null {
  try {
    return new PublicKey(raw.trim()).toBase58();
  } catch {
    return null;
  }
}

async function getTokenBalance(wallet: string, mint: string): Promise<bigint> {
  const connection = createSolanaConnection("confirmed", 15_000);
  const owner = new PublicKey(wallet);
  const mintPk = new PublicKey(mint);
  const accounts = await connection.getParsedTokenAccountsByOwner(owner, { mint: mintPk });
  let total = BigInt(0);
  for (const { account } of accounts.value) {
    const amount = account.data.parsed?.info?.tokenAmount?.amount;
    if (amount) total += BigInt(amount);
  }
  return total;
}

/**
 * Checks whether `wallet` holds at least `minCount` unburnt NFT, Metaplex Core,
 * or compressed NFT (cNFT) asset(s) in `collectionAddress` using Helius DAS
 * `searchAssets`.
 *
 * Returns `true` when the wallet holds enough verified matching assets, `false`
 * when DAS responded cleanly with fewer matching assets (or invalid pubkeys), or
 * `null` when DAS is unavailable or unsupported on the configured RPC.
 */
export async function hasCollectionAssetViaDas(
  wallet: string,
  collectionAddress: string,
  minCount = 1,
  rpcUrl?: string,
): Promise<boolean | null> {
  const canonicalWallet = canonicalizeSolanaPubkey(wallet);
  const canonicalCollection = canonicalizeSolanaPubkey(collectionAddress);
  if (!canonicalWallet || !canonicalCollection) {
    return false;
  }

  const endpoint = rpcUrl?.trim() || defaultRpcUrl();
  const requiredCount = Math.max(
    1,
    Math.min(MAX_DAS_COLLECTION_COUNT, Math.floor(minCount)),
  );

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "thread-gate-das",
        method: "searchAssets",
        params: {
          ownerAddress: canonicalWallet,
          grouping: ["collection", canonicalCollection],
          burnt: false,
          page: 1,
          limit: requiredCount,
          options: {
            showUnverifiedCollections: false,
          },
        },
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(DAS_RPC_TIMEOUT_MS),
    });

    if (!res.ok) return null;
    const json = (await res.json()) as DasSearchAssetsResponse;
    if (json.error || !json.result || !Array.isArray(json.result.items)) {
      return null;
    }

    const activeCount = json.result.items.filter((item) => {
      if (!item || item.burnt === true) return false;
      if (item.ownership?.owner !== canonicalWallet) return false;
      if (!Array.isArray(item.grouping)) return false;
      return item.grouping.some(
        (g) =>
          Boolean(g) &&
          g.group_key === "collection" &&
          g.group_value === canonicalCollection &&
          g.verified !== false,
      );
    }).length;
    return activeCount >= requiredCount;
  } catch {
    return null;
  }
}

export async function checkThreadGate(input: {
  appId: string;
  targetHash: string;
  humanityTier?: number;
  reputation?: number;
  authorWallet?: string;
  /** Optional NFT / Metaplex Core / cNFT collection address to verify via Helius DAS. */
  requiredCollection?: string | null;
}): Promise<ThreadGateResult> {
  const gate = await prisma.protocolThreadGate.findUnique({
    where: {
      appId_targetHash: { appId: input.appId, targetHash: input.targetHash },
    },
  });

  const extraCollectionRaw = input.requiredCollection?.trim() || null;

  if ((!gate || !gate.enabled) && !extraCollectionRaw) return { allowed: true };

  const humanity = input.humanityTier ?? 0;
  const rep = input.reputation ?? 0;
  const gateInfo = gate && gate.enabled
    ? {
        minHumanityTier: gate.minHumanityTier,
        minReputation: gate.minReputation,
        requiredTokenMint: gate.requiredTokenMint,
        minTokenBalance: gate.minTokenBalance?.toString() ?? null,
      }
    : {
        minHumanityTier: 0,
        minReputation: 0,
        requiredTokenMint: extraCollectionRaw,
        minTokenBalance: "1",
      };

  let enforcedRequiredMint: string | null = null;

  if (gate && gate.enabled) {
    if (humanity < gate.minHumanityTier) {
      return {
        allowed: false,
        reason: `Requires humanity tier ${gate.minHumanityTier}+`,
        gate: gateInfo,
      };
    }

    if (rep < gate.minReputation) {
      return {
        allowed: false,
        reason: `Requires reputation ${gate.minReputation}+`,
        gate: gateInfo,
      };
    }

    if (gate.requiredTokenMint) {
      if (!input.authorWallet) {
        return {
          allowed: false,
          reason: "Token gate requires wallet for balance check",
          gate: gateInfo,
        };
      }

      const canonicalWallet = canonicalizeSolanaPubkey(input.authorWallet);
      const canonicalMint = canonicalizeSolanaPubkey(gate.requiredTokenMint);
      if (!canonicalWallet || !canonicalMint) {
        return {
          allowed: false,
          reason: "Invalid wallet or token mint for gate check",
          gate: gateInfo,
        };
      }

      // Enforce minTokenBalance >= 1n whenever requiredTokenMint is set (M-V4-03).
      const rawMinBal = gate.minTokenBalance ?? BigInt(1);
      const minBal = rawMinBal < BigInt(1) ? BigInt(1) : rawMinBal;
      enforcedRequiredMint = canonicalMint;

      let splCheckFailed = false;
      let splSatisfied = false;

      try {
        const balance = await getTokenBalance(canonicalWallet, canonicalMint);
        if (balance >= minBal) {
          splSatisfied = true;
        }
      } catch {
        splCheckFailed = true;
      }

      if (!splSatisfied) {
        // Also support NFT collections / Metaplex Core / cNFTs via Helius DAS `searchAssets`
        // when the required balance is within collection item count bounds.
        let dasResult: boolean | null = null;
        if (minBal <= BigInt(MAX_DAS_COLLECTION_COUNT)) {
          dasResult = await hasCollectionAssetViaDas(
            canonicalWallet,
            canonicalMint,
            Number(minBal),
          );
        }

        if (dasResult !== true) {
          if (splCheckFailed && dasResult === null) {
            return {
              allowed: false,
              transient: true,
              reason: "Token balance check failed",
              gate: gateInfo,
            };
          }
          return {
            allowed: false,
            reason: `Requires token balance >= ${minBal.toString()}`,
            gate: gateInfo,
          };
        }
      }
    }
  }

  if (extraCollectionRaw) {
    const canonicalExtraCollection = canonicalizeSolanaPubkey(extraCollectionRaw);
    if (!canonicalExtraCollection) {
      return {
        allowed: false,
        reason: "Invalid collection address for thread gate",
        gate: gateInfo,
      };
    }

    // Track enforcedRequiredMint explicitly so a disabled DB gate can never bypass extraCollection (H-V4-04).
    if (canonicalExtraCollection !== enforcedRequiredMint) {
      if (!input.authorWallet) {
        return {
          allowed: false,
          reason: "Token gate requires wallet for balance check",
          gate: gateInfo,
        };
      }

      const canonicalWallet = canonicalizeSolanaPubkey(input.authorWallet);
      if (!canonicalWallet) {
        return {
          allowed: false,
          reason: "Invalid wallet for thread gate",
          gate: gateInfo,
        };
      }

      const dasMatch = await hasCollectionAssetViaDas(
        canonicalWallet,
        canonicalExtraCollection,
        1,
      );
      if (dasMatch !== true) {
        if (dasMatch === null) {
          // Fall back to standard SPL check when DAS is unavailable on a non-Helius RPC.
          try {
            const balance = await getTokenBalance(canonicalWallet, canonicalExtraCollection);
            if (balance >= BigInt(1)) {
              return { allowed: true };
            }
          } catch {
            return {
              allowed: false,
              transient: true,
              reason: "Token balance check failed",
              gate: gateInfo,
            };
          }
        }
        return {
          allowed: false,
          reason: `Requires asset from collection ${canonicalExtraCollection}`,
          gate: gateInfo,
        };
      }
    }
  }

  return { allowed: true };
}

export async function getThreadGate(appId: string, targetHash: string) {
  return prisma.protocolThreadGate.findUnique({
    where: { appId_targetHash: { appId, targetHash } },
  });
}

export async function upsertThreadGate(input: {
  appId: string;
  targetHash: string;
  minHumanityTier?: number;
  minReputation?: number;
  requiredTokenMint?: string | null;
  minTokenBalance?: bigint | null;
  enabled?: boolean;
}) {
  const normalizedMint = input.requiredTokenMint
    ? canonicalizeSolanaPubkey(input.requiredTokenMint)
    : null;
  if (input.requiredTokenMint && !normalizedMint) {
    throw new Error("Invalid requiredTokenMint");
  }
  const normalizedMinBal = normalizedMint
    ? input.minTokenBalance !== undefined && input.minTokenBalance !== null
      ? input.minTokenBalance < BigInt(1)
        ? BigInt(1)
        : input.minTokenBalance
      : BigInt(1)
    : (input.minTokenBalance ?? null);

  return prisma.protocolThreadGate.upsert({
    where: {
      appId_targetHash: { appId: input.appId, targetHash: input.targetHash },
    },
    create: {
      appId: input.appId,
      targetHash: input.targetHash,
      minHumanityTier: input.minHumanityTier ?? 0,
      minReputation: input.minReputation ?? 0,
      requiredTokenMint: normalizedMint,
      minTokenBalance: normalizedMinBal,
      enabled: input.enabled ?? true,
    },
    update: {
      minHumanityTier: input.minHumanityTier ?? 0,
      minReputation: input.minReputation ?? 0,
      requiredTokenMint: normalizedMint,
      minTokenBalance: normalizedMinBal,
      enabled: input.enabled ?? true,
    },
  });
}
