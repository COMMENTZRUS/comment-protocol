import { Connection, PublicKey } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import {
  HUMANITY_TIER_WALLET_AGED,
  HUMANITY_TIER_WORLD_ID,
} from "./humanity";
import { defaultRpcUrl } from "./rpc";

const MIN_WALLET_AGE_MS = 30 * 24 * 60 * 60 * 1000;

async function isWalletAgedOnChain(wallet: string): Promise<boolean> {
  try {
    const connection = new Connection(defaultRpcUrl(), "confirmed");
    const pubkey = new PublicKey(wallet);
    const sigs = await connection.getSignaturesForAddress(pubkey, { limit: 1000 });
    if (sigs.length === 0) return false;
    const oldest = sigs[sigs.length - 1];
    if (oldest.blockTime) {
      return Date.now() - oldest.blockTime * 1000 >= MIN_WALLET_AGE_MS;
    }
    return sigs.length >= 100;
  } catch {
    return false;
  }
}

/** Tier 2: wallet aged on Solana or on-chain protocol profile exists. */
export async function maybeBumpWalletAgedTier(
  userId: string | null | undefined,
  wallet: string,
): Promise<void> {
  if (!userId || !wallet) return;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { humanityTier: true, onChainProfilePda: true },
  });
  if (!user || user.humanityTier >= HUMANITY_TIER_WORLD_ID) return;
  if (user.humanityTier >= HUMANITY_TIER_WALLET_AGED) return;

  const aged = Boolean(user.onChainProfilePda) || (await isWalletAgedOnChain(wallet));
  if (!aged) return;

  await prisma.user.updateMany({
    where: { id: userId, humanityTier: { lt: HUMANITY_TIER_WALLET_AGED } },
    data: { humanityTier: HUMANITY_TIER_WALLET_AGED },
  });
}
