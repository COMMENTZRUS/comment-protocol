import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import {
  buildCreateUserProfileInstruction,
  findConfigPda,
  findUserProfilePda,
} from "@/lib/protocol/anchor-instructions";
import { cidToBytes32 } from "@/lib/protocol/category";
import { pinJsonObject } from "@/lib/protocol/ipfs";

function defaultRpcUrl(): string {
  const configured = process.env.SOLANA_RPC_URL?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    return "https://api.mainnet-beta.solana.com";
  }
  return "https://api.devnet.solana.com";
}

function getProgramId(): PublicKey | null {
  const raw = process.env.COMMENT_PROTOCOL_PROGRAM_ID?.trim();
  if (!raw) return null;
  try {
    return new PublicKey(raw);
  } catch {
    return null;
  }
}

export type ProfileStatus = {
  wallet: string;
  onChainProfileExists: boolean;
  profilePda: string | null;
  profileCidHash: string | null;
  offChainReputation: number;
  humanityTier: number;
};

export async function getProfileStatus(wallet: string): Promise<ProfileStatus> {
  const programId = getProgramId();
  let onChainProfileExists = false;
  let profilePda: string | null = null;

  if (programId) {
    try {
      const owner = new PublicKey(wallet);
      const configPda = findConfigPda(programId);
      const pda = findUserProfilePda(programId, configPda, owner);
      profilePda = pda.toBase58();
      const connection = new Connection(defaultRpcUrl(), "confirmed");
      const info = await connection.getAccountInfo(pda);
      onChainProfileExists = Boolean(info?.data?.length);
    } catch {
      /* invalid wallet or RPC */
    }
  }

  const user = await prisma.user.findFirst({
    where: { walletAddress: wallet },
    select: {
      protocolReputationScore: true,
      humanityTier: true,
      profileCidHash: true,
    },
  });

  return {
    wallet,
    onChainProfileExists,
    profilePda,
    profileCidHash: user?.profileCidHash ?? null,
    offChainReputation: user?.protocolReputationScore ?? 0,
    humanityTier: user?.humanityTier ?? 0,
  };
}

export async function prepareCreateProfileTransaction(wallet: string): Promise<{
  transaction: string;
  profilePda: string;
  profileCid: string;
  profileCidHash: string;
}> {
  const programId = getProgramId();
  if (!programId) throw new Error("COMMENT_PROTOCOL_PROGRAM_ID not configured");

  const owner = new PublicKey(wallet);
  const configPda = findConfigPda(programId);
  const userProfilePda = findUserProfilePda(programId, configPda, owner);

  const connection = new Connection(defaultRpcUrl(), "confirmed");
  const existing = await connection.getAccountInfo(userProfilePda);
  if (existing) {
    throw new Error("On-chain profile already exists");
  }

  const { cid, cidHash } = await pinJsonObject("comment-protocol-profile.v1", {
    schema: "profile.v1",
    protocol: "comment-protocol",
    wallet,
    created_at: new Date().toISOString(),
  });

  const ix = buildCreateUserProfileInstruction({
    programId,
    configPda,
    owner,
    userProfilePda,
    profileCidHash: cidToBytes32(cidHash),
  });

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const tx = new Transaction({
    feePayer: owner,
    blockhash,
    lastValidBlockHeight,
  }).add(ix);

  return {
    transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    profilePda: userProfilePda.toBase58(),
    profileCid: cid,
    profileCidHash: cidHash,
  };
}

export async function confirmProfileCreation(
  wallet: string,
  txSignature: string,
  profilePda: string,
  profileCidHash: string,
): Promise<void> {
  const programId = getProgramId();
  if (!programId) return;

  const connection = new Connection(defaultRpcUrl(), "confirmed");
  const status = await connection.getSignatureStatus(txSignature);
  if (status?.value?.err) {
    throw new Error("Profile transaction failed on-chain");
  }

  const pda = new PublicKey(profilePda);
  const info = await connection.getAccountInfo(pda);
  if (!info) {
    throw new Error("Profile account not found after transaction");
  }

  await prisma.user.updateMany({
    where: { walletAddress: wallet },
    data: {
      onChainProfilePda: profilePda,
      profileCidHash,
    },
  });
}
