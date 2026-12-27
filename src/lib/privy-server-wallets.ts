import { PrivyClient } from "@privy-io/node";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import { prependPriorityFeeInstructions } from "@/lib/protocol/solana-priority-fee";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
  getSolanaPrizeTreasuryAddress,
  isValidEthAddress,
  isValidSolanaAddress,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";

function getPrivyServerClient(): PrivyClient {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID?.trim();
  const appSecret = process.env.PRIVY_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    throw new Error(
      "Privy server credentials (NEXT_PUBLIC_PRIVY_APP_ID / PRIVY_APP_SECRET) are not configured."
    );
  }
  return new PrivyClient({ appId, appSecret });
}

export type PrivyServerWalletRef = {
  id: string;
  address: string;
};

/**
 * Returns the configured Privy Solana Server Wallet strictly reserved for user prize pools.
 * Set `PRIVY_SOLANA_PRIZE_WALLET_ID` + `NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS` in Vercel.
 */
export function getPrivySolanaServerWallet(): PrivyServerWalletRef | null {
  const id = process.env.PRIVY_SOLANA_PRIZE_WALLET_ID?.trim();
  const address = getSolanaPrizeTreasuryAddress();
  if (!id || !address || !isValidSolanaAddress(address)) return null;
  return { id, address };
}

/**
 * Returns the configured Privy Ethereum Server Wallet strictly reserved for user prize pools.
 * Set `PRIVY_ETH_PRIZE_WALLET_ID` + `NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS` in Vercel.
 */
export function getPrivyEthServerWallet(): PrivyServerWalletRef | null {
  const id = process.env.PRIVY_ETH_PRIZE_WALLET_ID?.trim();
  const address = getEthPrizeTreasuryAddress();
  if (!id || !address || !isValidEthAddress(address)) return null;
  return { id, address };
}

/**
 * Returns the dedicated Privy Solana Server Wallet for Comment Protocol 3.5% revenue.
 * Set `PRIVY_SOLANA_REVENUE_WALLET_ID` + `NEXT_PUBLIC_SOLANA_FEE_ADDRESS` in Vercel.
 */
export function getPrivySolanaRevenueServerWallet(): PrivyServerWalletRef | null {
  const id = process.env.PRIVY_SOLANA_REVENUE_WALLET_ID?.trim();
  const address = getSolanaFeeAddress();
  if (!id || !address || !isValidSolanaAddress(address)) return null;
  return { id, address };
}

/**
 * Returns the dedicated Privy Ethereum Server Wallet for Comment Protocol 3.5% revenue.
 * Set `PRIVY_ETH_REVENUE_WALLET_ID` + `NEXT_PUBLIC_ETH_FEE_ADDRESS` in Vercel.
 */
export function getPrivyEthRevenueServerWallet(): PrivyServerWalletRef | null {
  const id = process.env.PRIVY_ETH_REVENUE_WALLET_ID?.trim();
  const address = getEthFeeAddress();
  if (!id || !address || !isValidEthAddress(address)) return null;
  return { id, address };
}

/**
 * Signs a Solana transaction via the Privy Solana Server Wallet and broadcasts it on
 * our configured `SOLANA_RPC_URL` (used for both automated USDC claims and Multi-Splitter sync).
 */
export async function signAndSendSolanaTxViaPrivy(
  tx: Transaction,
  connection?: Connection
): Promise<string> {
  const wallet = getPrivySolanaServerWallet();
  if (!wallet) {
    throw new Error(
      "Privy Solana Server Wallet is not configured yet (set PRIVY_SOLANA_PRIZE_WALLET_ID)."
    );
  }
  const conn = connection ?? new Connection(getSolanaRpcUrl(), "confirmed");
  const payerPk = new PublicKey(wallet.address);

  await prependPriorityFeeInstructions(tx, {
    rpcUrl: conn.rpcEndpoint,
    feePayer: payerPk,
    computeUnitLimit: 250_000,
  });

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.feePayer = payerPk;
  tx.recentBlockhash = blockhash;

  const serialized = tx.serialize({
    requireAllSignatures: false,
    verifySignatures: false,
  });

  const privy = getPrivyServerClient();
  const signed = await privy.wallets().solana().signTransaction(wallet.id, {
    transaction: new Uint8Array(serialized),
  });

  const signedBytes = Buffer.from(signed.signed_transaction, "base64");
  const sig = await conn.sendRawTransaction(signedBytes, {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });
  const conf = await conn.confirmTransaction(
    { signature: sig, blockhash, lastValidBlockHeight },
    "confirmed"
  );
  if (conf.value.err) {
    throw new Error(
      `Solana transaction failed on-chain (${sig}): ${JSON.stringify(conf.value.err)}`
    );
  }
  return sig;
}

/**
 * Verifies whether a Privy user has a linked Ethereum wallet matching `ethAddress` (case-insensitive).
 */
export async function verifyPrivyUserOwnsEthWallet(
  privyDid: string,
  ethAddress: string
): Promise<boolean> {
  const did = privyDid.trim();
  const target = ethAddress.trim().toLowerCase();
  if (!did || !target || !isValidEthAddress(target)) return false;
  try {
    const privy = getPrivyServerClient();
    const user = await privy.users()._get(did);
    const linked = user?.linked_accounts;
    if (!Array.isArray(linked)) return false;
    for (const acc of linked) {
      if (
        acc.type === "wallet" &&
        acc.chain_type === "ethereum" &&
        typeof acc.address === "string" &&
        acc.address.trim().toLowerCase() === target
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Sends SPL USDC from the Privy Solana Server Wallet to a winning commenter's Solana address.
 */
export async function sendSolanaUsdcFromPrivyServerWallet(params: {
  destinationOwner: string;
  amountMicroUsdc: bigint;
}): Promise<string> {
  const wallet = getPrivySolanaServerWallet();
  if (!wallet) {
    throw new Error(
      "Privy Solana Server Wallet is not configured (set PRIVY_SOLANA_PRIZE_WALLET_ID)."
    );
  }
  if (!isValidSolanaAddress(params.destinationOwner)) {
    throw new Error("Invalid Solana destination wallet address.");
  }
  if (params.amountMicroUsdc <= BigInt(0)) {
    throw new Error("Payout amount must be positive.");
  }

  const conn = new Connection(getSolanaRpcUrl(), "confirmed");
  const fromPk = new PublicKey(wallet.address);
  const toPk = new PublicKey(params.destinationOwner);
  const mintPk = new PublicKey(SOLANA_USDC_MINT);

  const fromAta = getAssociatedTokenAddressSync(mintPk, fromPk, false);
  const toAta = getAssociatedTokenAddressSync(mintPk, toPk, true);

  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(fromPk, toAta, toPk, mintPk),
    createTransferInstruction(fromAta, toAta, fromPk, params.amountMicroUsdc)
  );

  return signAndSendSolanaTxViaPrivy(tx, conn);
}

function encodeErc20TransferCalldata(toAddress: string, amountMicro: bigint): `0x${string}` {
  const clean = toAddress.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(clean)) {
    throw new Error("Invalid Ethereum destination address.");
  }
  const toPadded = clean.slice(2).padStart(64, "0");
  const amtHex = amountMicro.toString(16).padStart(64, "0");
  return `0xa9059cbb${toPadded}${amtHex}` as `0x${string}`;
}

/**
 * Sends ERC-20 USDC from the Privy Ethereum Server Wallet to a winning commenter's Ethereum address.
 */
export async function sendEthUsdcFromPrivyServerWallet(params: {
  destinationAddress: string;
  amountMicroUsdc: bigint;
  chainId?: number;
}): Promise<string> {
  const wallet = getPrivyEthServerWallet();
  if (!wallet) {
    throw new Error(
      "Privy Ethereum Server Wallet is not configured yet (set PRIVY_ETH_PRIZE_WALLET_ID)."
    );
  }
  if (!isValidEthAddress(params.destinationAddress)) {
    throw new Error("Invalid Ethereum destination wallet address.");
  }
  if (params.amountMicroUsdc <= BigInt(0)) {
    throw new Error("Payout amount must be positive.");
  }

  const chainId = params.chainId ?? ETH_PRIZE_CHAIN_ID;
  const calldata = encodeErc20TransferCalldata(
    params.destinationAddress,
    params.amountMicroUsdc
  );

  const privy = getPrivyServerClient();
  const res = await privy.wallets().ethereum().sendTransaction(wallet.id, {
    caip2: `eip155:${chainId}`,
    params: {
      transaction: {
        to: ETH_USDC_ADDRESS,
        data: calldata,
        value: "0x0",
      },
    },
  });

  if (!res.hash) {
    throw new Error("Privy Ethereum Server Wallet did not return a transaction hash.");
  }
  return res.hash;
}

/**
 * Provisions a brand-new pair of dedicated Privy Server Wallets (Solana + Ethereum)
 * strictly for Comment Protocol Prize Pool reserves & automated payouts.
 */
export async function provisionPrivyPrizeServerWallets(): Promise<{
  solana: PrivyServerWalletRef;
  ethereum: PrivyServerWalletRef;
}> {
  const privy = getPrivyServerClient();
  const [sol, eth] = await Promise.all([
    privy.wallets().create({ chain_type: "solana" }),
    privy.wallets().create({ chain_type: "ethereum" }),
  ]);
  return {
    solana: { id: sol.id, address: sol.address },
    ethereum: { id: eth.id, address: eth.address },
  };
}
