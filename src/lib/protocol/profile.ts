import { createHash } from "node:crypto";
import { PublicKey, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import {
  buildCreateUserProfileInstruction,
  findConfigPda,
  findUserProfilePda,
} from "@/lib/protocol/anchor-instructions";
import { cidToBytes32 } from "@/lib/protocol/category";
import { pinJsonObject } from "@/lib/protocol/ipfs";
import { prependPriorityFeeInstructions } from "@/lib/protocol/solana-priority-fee";
import { createSolanaConnection } from "./rpc";

/**
 * Anchor `UserProfile` layout (`commentzrus-ecosystem-contracts/programs/comment-protocol/src/state.rs`):
 * - [0..8]   Anchor account discriminator = sha256("account:UserProfile")[0..8]
 * - [8..40]  config: Pubkey (32 bytes)
 * - [40..72] owner: Pubkey (32 bytes)
 * - [72..104] profile_cid_hash: [u8; 32] (32 bytes)
 * - [104..184] counters & timestamps (10 * 8 = 80 bytes)
 * - [184]    status: u8
 * - [185]    bump: u8
 */
const USER_PROFILE_ACCOUNT_DISCRIMINATOR = createHash("sha256")
  .update("account:UserProfile")
  .digest()
  .subarray(0, 8);
const USER_PROFILE_CONFIG_OFFSET = 8;
const USER_PROFILE_OWNER_OFFSET = 40;
const USER_PROFILE_CID_HASH_OFFSET = 72;
export const USER_PROFILE_MIN_LEN = 186;

export class ProfileValidationError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ProfileValidationError";
    this.status = status;
  }
}

export function isValidSolanaTxSignature(sig: string): boolean {
  try {
    return bs58.decode(sig).length === 64;
  } catch {
    return false;
  }
}

/**
 * Parses and validates the authoritative on-chain `UserProfile` account buffer (M-V4-08),
 * verifying the Anchor discriminator, `config` PDA, `owner` pubkey, and non-zero `profile_cid_hash`.
 */
export function parseOnChainUserProfileAccount(
  data: Buffer | Uint8Array,
  expectedConfigPda: PublicKey,
  expectedOwner: PublicKey,
): { profileCidHash: string } {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < USER_PROFILE_MIN_LEN) {
    throw new ProfileValidationError("On-chain UserProfile account data is truncated", 400);
  }
  if (!buf.subarray(0, 8).equals(USER_PROFILE_ACCOUNT_DISCRIMINATOR)) {
    throw new ProfileValidationError("Invalid on-chain UserProfile account discriminator", 400);
  }
  const onChainConfig = new PublicKey(
    buf.subarray(USER_PROFILE_CONFIG_OFFSET, USER_PROFILE_CONFIG_OFFSET + 32),
  );
  if (!onChainConfig.equals(expectedConfigPda)) {
    throw new ProfileValidationError("On-chain UserProfile config mismatch", 400);
  }
  const onChainOwner = new PublicKey(
    buf.subarray(USER_PROFILE_OWNER_OFFSET, USER_PROFILE_OWNER_OFFSET + 32),
  );
  if (!onChainOwner.equals(expectedOwner)) {
    throw new ProfileValidationError("On-chain UserProfile owner mismatch", 400);
  }
  const profileCidHash = buf
    .subarray(USER_PROFILE_CID_HASH_OFFSET, USER_PROFILE_CID_HASH_OFFSET + 32)
    .toString("hex");
  if (/^0{64}$/.test(profileCidHash)) {
    throw new ProfileValidationError("On-chain UserProfile has an empty profile_cid_hash", 400);
  }
  return { profileCidHash };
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
  let onChainProfileCidHash: string | null = null;

  if (programId) {
    try {
      const owner = new PublicKey(wallet);
      const configPda = findConfigPda(programId);
      const pda = findUserProfilePda(programId, configPda, owner);
      profilePda = pda.toBase58();
      const connection = createSolanaConnection("confirmed");
      const info = await connection.getAccountInfo(pda);
      if (info && info.owner.equals(programId) && info.data.length >= USER_PROFILE_MIN_LEN) {
        try {
          onChainProfileCidHash = parseOnChainUserProfileAccount(
            info.data,
            configPda,
            owner,
          ).profileCidHash;
          onChainProfileExists = true;
        } catch {
          onChainProfileExists = false;
        }
      }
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
    profileCidHash: onChainProfileCidHash ?? user?.profileCidHash ?? null,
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
  if (!programId) {
    throw new ProfileValidationError("On-chain profile program is not configured", 503);
  }

  const owner = new PublicKey(wallet);
  const configPda = findConfigPda(programId);
  const userProfilePda = findUserProfilePda(programId, configPda, owner);

  const connection = createSolanaConnection("confirmed");
  const existing = await connection.getAccountInfo(userProfilePda);
  if (existing) {
    throw new ProfileValidationError("On-chain profile already exists", 409);
  }

  const { cid, cidHash } = await pinJsonObject("comment-protocol-profile.v1", {
    schema: "profile.v1",
    protocol: "comment-protocol",
    wallet,
  });

  const ix = buildCreateUserProfileInstruction({
    programId,
    configPda,
    owner,
    userProfilePda,
    profileCidHash: cidToBytes32(cidHash),
  });

  const tx = new Transaction();
  tx.feePayer = owner;
  tx.add(ix);

  await prependPriorityFeeInstructions(tx, {
    rpcUrl: connection.rpcEndpoint,
    feePayer: owner,
    computeUnitLimit: 100_000,
  });

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;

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
  _callerProfileCidHash?: string,
  userId?: string,
): Promise<{ profilePda: string; profileCidHash: string }> {
  const programId = getProgramId();
  if (!programId) {
    throw new ProfileValidationError("On-chain profile program is not configured", 503);
  }

  const cleanSig = txSignature.trim();
  if (!isValidSolanaTxSignature(cleanSig)) {
    throw new ProfileValidationError("Invalid txSignature", 400);
  }

  const ownerPk = new PublicKey(wallet);
  const configPda = findConfigPda(programId);
  const expectedPda = findUserProfilePda(programId, configPda, ownerPk);
  if (profilePda.trim() !== expectedPda.toBase58()) {
    throw new ProfileValidationError("Profile PDA does not match expected address", 400);
  }

  const connection = createSolanaConnection("confirmed");
  const tx = await connection.getParsedTransaction(cleanSig, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  if (!tx || !tx.meta || tx.meta.err !== null) {
    throw new ProfileValidationError("Profile transaction is not confirmed on-chain", 400);
  }

  // M-V4-08: Verify txSignature actually references the owner signer, program ID, and profile PDA.
  const accountKeys = tx.transaction.message.accountKeys;
  const ownerSigned = accountKeys.some((k) => k.signer && k.pubkey.equals(ownerPk));
  const touchesProgram = accountKeys.some((k) => k.pubkey.equals(programId));
  const touchesPda = accountKeys.some((k) => k.pubkey.equals(expectedPda));
  if (!ownerSigned || !touchesProgram || !touchesPda) {
    throw new ProfileValidationError(
      "Profile transaction does not match wallet, program, or profile PDA",
      400,
    );
  }

  // M-V4-08: Read and parse the authoritative 32-byte `profile_cid_hash` directly from the
  // on-chain `UserProfile` account instead of trusting caller-supplied `profileCidHash`.
  const info = await connection.getAccountInfo(expectedPda, "confirmed");
  if (info == null || !info.owner.equals(programId)) {
    throw new ProfileValidationError("Profile account not found or invalid owner", 400);
  }

  const { profileCidHash: authoritativeProfileCidHash } = parseOnChainUserProfileAccount(
    info.data,
    configPda,
    ownerPk,
  );

  await prisma.user.updateMany({
    where: userId ? { id: userId } : { walletAddress: wallet },
    data: {
      onChainProfilePda: expectedPda.toBase58(),
      profileCidHash: authoritativeProfileCidHash,
    },
  });

  return {
    profilePda: expectedPda.toBase58(),
    profileCidHash: authoritativeProfileCidHash,
  };
}
