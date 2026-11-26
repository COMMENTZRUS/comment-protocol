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

export async function getPrivyUserSolanaWallets(
  privyDid: string
): Promise<string[]> {
  const did = privyDid.trim();
  if (!did) return [];
  const privy = getPrivyClient();
  if (!privy) return [];
  try {
    const user = await privy.users()._get(did);
    const linked = user?.linked_accounts;
    if (!Array.isArray(linked)) return [];
    const out: string[] = [];
    for (const acc of linked) {
      if (
        acc.type === "wallet" &&
        acc.chain_type === "solana" &&
        typeof acc.address === "string" &&
        acc.address.trim()
      ) {
        out.push(acc.address.trim());
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function verifyPrivyUserOwnsSolanaWallet(
  privyDid: string,
  walletAddress: string
): Promise<boolean> {
  const target = walletAddress.trim();
  if (!target) return false;
  const wallets = await getPrivyUserSolanaWallets(privyDid);
  return wallets.includes(target);
}
