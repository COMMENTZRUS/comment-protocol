import { Connection, PublicKey } from "@solana/web3.js";

import { prisma } from "@/lib/prisma";

import { defaultRpcUrl } from "@/lib/protocol/rpc";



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



export async function checkThreadGate(input: {

  appId: string;

  targetHash: string;

  humanityTier?: number;

  reputation?: number;

  authorWallet?: string;

}): Promise<ThreadGateResult> {

  const gate = await prisma.protocolThreadGate.findUnique({

    where: {

      appId_targetHash: { appId: input.appId, targetHash: input.targetHash },

    },

  });



  if (!gate || !gate.enabled) return { allowed: true };



  const humanity = input.humanityTier ?? 0;

  const rep = input.reputation ?? 0;

  const gateInfo = {

    minHumanityTier: gate.minHumanityTier,

    minReputation: gate.minReputation,

    requiredTokenMint: gate.requiredTokenMint,

    minTokenBalance: gate.minTokenBalance?.toString() ?? null,

  };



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

    try {

      const balance = await getTokenBalance(input.authorWallet, gate.requiredTokenMint);

      const minBal = gate.minTokenBalance ?? BigInt(1);

      if (balance < minBal) {

        return {

          allowed: false,

          reason: `Requires token balance >= ${minBal.toString()}`,

          gate: gateInfo,

        };

      }

    } catch {

      return {

        allowed: false,

        reason: "Token balance check failed",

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


