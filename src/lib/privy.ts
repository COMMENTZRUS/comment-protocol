import { PrivyClient } from "@privy-io/node";

function getPrivyClient(): PrivyClient | null {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID;
  const appSecret = process.env.PRIVY_APP_SECRET;
  if (!appId || !appSecret) return null;
  const jwtVerificationKey = process.env.PRIVY_JWT_VERIFICATION_KEY;
  return new PrivyClient({
    appId,
    appSecret,
    ...(jwtVerificationKey ? { jwtVerificationKey } : {}),
  });
}

export async function verifyBearerAccessToken(
  authorization: string | null
): Promise<{ userId: string } | null> {
  const token =
    authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : null;
  if (!token) return null;
  const privy = getPrivyClient();
  if (!privy) return null;
  try {
    const verified = await privy.utils().auth().verifyAuthToken(token);
    return { userId: verified.user_id };
  } catch {
    return null;
  }
}

export async function verifyPrivyUserOwnsSolanaWallet(
  privyDid: string,
  walletAddress: string
): Promise<boolean> {
  const did = privyDid.trim();
  const target = walletAddress.trim();
  if (!did || !target) return false;
  const privy = getPrivyClient();
  if (!privy) return false;
  try {
    const user = await privy.users()._get(did);
    const linked = user?.linked_accounts;
    if (!Array.isArray(linked)) return false;
    return linked.some(
      (acc) =>
        acc.type === "wallet" &&
        acc.chain_type === "solana" &&
        typeof acc.address === "string" &&
        acc.address === target
    );
  } catch {
    return false;
  }
}

export async function verifyPrivyUserOwnsEvmWallet(
  privyDid: string,
  ethAddress: string
): Promise<boolean> {
  const did = privyDid.trim();
  const target = ethAddress.trim().toLowerCase();
  if (!did || !/^0x[0-9a-f]{40}$/.test(target)) return false;
  const privy = getPrivyClient();
  if (!privy) return false;
  try {
    const user = await privy.users()._get(did);
    const linked = user?.linked_accounts;
    if (!Array.isArray(linked)) return false;
    return linked.some((acc) => {
      if (
        acc.type === "wallet" &&
        acc.chain_type === "ethereum" &&
        typeof acc.address === "string"
      ) {
        return acc.address.toLowerCase() === target;
      }
      if (
        acc.type === "smart_wallet" &&
        "address" in acc &&
        typeof acc.address === "string"
      ) {
        return acc.address.toLowerCase() === target;
      }
      return false;
    });
  } catch {
    return false;
  }
}
