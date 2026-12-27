import { Connection, PublicKey } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import { defaultRpcUrl } from "@/lib/protocol/rpc";

const DAS_RPC_TIMEOUT_MS = 6_000;
const MAX_DAS_COLLECTION_COUNT = 1_000;

export type ThreadGateResult = {
  allowed: boolean;
  reason?: string;
  gate?: {
    minHumanityTier: number;
    minReputation: number;
    requiredTokenMint: string | null;
    minTokenBalance: string | null;
  };
};

type DasSearchAssetsResponse = {
  result?: {
    items?: Array<{ id?: string; burnt?: boolean }>;
    total?: number;
  };
  error?: { code?: number; message?: string };
};

async function getTokenBalance(wallet: string, mint: string): Promise<bigint> {
  const connection = new Connection(defaultRpcUrl(), "confirmed");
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
 * Returns `true` when the wallet holds enough matching assets, `false` when DAS
 * responded cleanly with fewer matching assets, or `null` when DAS is unavailable
 * or unsupported on the configured RPC.
 */
export async function hasCollectionAssetViaDas(
  wallet: string,
  collectionAddress: string,
  minCount = 1,
  rpcUrl?: string,
): Promise<boolean | null> {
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
          ownerAddress: wallet,
          grouping: ["collection", collectionAddress],
          limit: requiredCount,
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

    const activeCount = json.result.items.filter(
      (item) => item && item.burnt !== true,
    ).length;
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

  const extraCollection = input.requiredCollection?.trim() || null;

  if ((!gate || !gate.enabled) && !extraCollection) return { allowed: true };

  const humanity = input.humanityTier ?? 0;
  const rep = input.reputation ?? 0;
  const gateInfo = gate
    ? {
        minHumanityTier: gate.minHumanityTier,
        minReputation: gate.minReputation,
        requiredTokenMint: gate.requiredTokenMint,
        minTokenBalance: gate.minTokenBalance?.toString() ?? null,
      }
    : {
        minHumanityTier: 0,
        minReputation: 0,
        requiredTokenMint: extraCollection,
        minTokenBalance: "1",
      };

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

      const minBal = gate.minTokenBalance ?? BigInt(1);
      let splCheckFailed = false;
      let splSatisfied = false;

      try {
        const balance = await getTokenBalance(
          input.authorWallet,
          gate.requiredTokenMint,
        );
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
            input.authorWallet,
            gate.requiredTokenMint,
            Number(minBal),
          );
        }

        if (dasResult !== true) {
          if (splCheckFailed && dasResult === null) {
            return {
              allowed: false,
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

  if (extraCollection && extraCollection !== gate?.requiredTokenMint) {
    if (!input.authorWallet) {
      return {
        allowed: false,
        reason: "Token gate requires wallet for balance check",
        gate: gateInfo,
      };
    }

    const dasMatch = await hasCollectionAssetViaDas(
      input.authorWallet,
      extraCollection,
      1,
    );
    if (dasMatch !== true) {
      if (dasMatch === null) {
        // Fall back to standard SPL check when DAS is unavailable on a non-Helius RPC.
        try {
          const balance = await getTokenBalance(input.authorWallet, extraCollection);
          if (balance >= BigInt(1)) {
            return { allowed: true };
          }
        } catch {
          return {
            allowed: false,
            reason: "Token balance check failed",
            gate: gateInfo,
          };
        }
      }
      return {
        allowed: false,
        reason: `Requires asset from collection ${extraCollection}`,
        gate: gateInfo,
      };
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
  return prisma.protocolThreadGate.upsert({
    where: {
      appId_targetHash: { appId: input.appId, targetHash: input.targetHash },
    },
    create: {
      appId: input.appId,
      targetHash: input.targetHash,
      minHumanityTier: input.minHumanityTier ?? 0,
      minReputation: input.minReputation ?? 0,
      requiredTokenMint: input.requiredTokenMint ?? null,
      minTokenBalance: input.minTokenBalance ?? null,
      enabled: input.enabled ?? true,
    },
    update: {
      minHumanityTier: input.minHumanityTier ?? 0,
      minReputation: input.minReputation ?? 0,
      requiredTokenMint: input.requiredTokenMint ?? null,
      minTokenBalance: input.minTokenBalance ?? null,
      enabled: input.enabled ?? true,
    },
  });
}
