import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { PrivyClient } from "@privy-io/node";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { parseJsonObject } from "@/lib/api-helpers";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";

async function verifyPrivyUserOwnsEthWallet(
  privyDid: string,
  ethAddress: string
): Promise<boolean> {
  const did = privyDid.trim();
  const target = ethAddress.trim().toLowerCase();
  if (!did || !target) return false;
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID;
  const appSecret = process.env.PRIVY_APP_SECRET;
  if (!appId || !appSecret) return false;
  const jwtVerificationKey = process.env.PRIVY_JWT_VERIFICATION_KEY;
  try {
    const privy = new PrivyClient({
      appId,
      appSecret,
      ...(jwtVerificationKey ? { jwtVerificationKey } : {}),
    });
    const user = await privy.users()._get(did);
    const linked = user?.linked_accounts;
    if (!Array.isArray(linked)) return false;
    return linked.some(
      (acc) =>
        acc.type === "wallet" &&
        acc.chain_type === "ethereum" &&
        typeof acc.address === "string" &&
        acc.address.trim().toLowerCase() === target
    );
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    walletAddress: user.walletAddress,
    ethWalletAddress: user.ethWalletAddress,
    preferredPayoutChain: user.preferredPayoutChain,
  });
}

export async function PATCH(req: NextRequest) {
  const rl = await checkRateLimit(`payout-pref:patch:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await parseJsonObject(req);
  if (!body) {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const data: {
    preferredPayoutChain?: string;
    walletAddress?: string;
    ethWalletAddress?: string;
  } = {};

  if (body.preferredPayoutChain !== undefined) {
    if (typeof body.preferredPayoutChain !== "string") {
      return NextResponse.json(
        { error: "preferredPayoutChain must be 'solana' or 'ethereum'." },
        { status: 400 }
      );
    }
    const c = body.preferredPayoutChain.trim().toLowerCase();
    if (!isValidPayoutChain(c)) {
      return NextResponse.json(
        { error: "preferredPayoutChain must be 'solana' or 'ethereum'." },
        { status: 400 }
      );
    }
    data.preferredPayoutChain = c;
  }

  if (body.walletAddress !== undefined && body.walletAddress !== null) {
    if (typeof body.walletAddress !== "string") {
      return NextResponse.json(
        { error: "Invalid Solana wallet address." },
        { status: 400 }
      );
    }
    const sol = body.walletAddress.trim();
    if (sol) {
      if (!isValidSolanaAddress(sol)) {
        return NextResponse.json(
          { error: "Invalid Solana wallet address." },
          { status: 400 }
        );
      }
      if (user.walletAddress !== sol) {
        const ownsSol = await verifyPrivyUserOwnsSolanaWallet(user.privyDid, sol);
        if (!ownsSol) {
          return NextResponse.json(
            { error: "Solana wallet must be linked to your Privy account before binding." },
            { status: 403 }
          );
        }
      }
      data.walletAddress = sol;
    }
  }

  if (body.ethWalletAddress !== undefined && body.ethWalletAddress !== null) {
    if (typeof body.ethWalletAddress !== "string") {
      return NextResponse.json(
        { error: "Invalid Ethereum wallet address (must start with 0x)." },
        { status: 400 }
      );
    }
    const eth = body.ethWalletAddress.trim().toLowerCase();
    if (eth) {
      if (!isValidEthAddress(eth)) {
        return NextResponse.json(
          { error: "Invalid Ethereum wallet address (must start with 0x)." },
          { status: 400 }
        );
      }
      if (user.ethWalletAddress?.toLowerCase() !== eth) {
        const ownsEth = await verifyPrivyUserOwnsEthWallet(user.privyDid, eth);
        if (!ownsEth) {
          return NextResponse.json(
            { error: "Ethereum wallet must be linked to your Privy account before binding." },
            { status: 403 }
          );
        }
      }
      data.ethWalletAddress = eth;
    }
  }

  try {
    const updated = await prisma.user.update({
      where: { id: user.id },
      data,
      select: {
        walletAddress: true,
        ethWalletAddress: true,
        preferredPayoutChain: true,
      },
    });
    return NextResponse.json({ ok: true, ...updated });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return NextResponse.json(
        { error: "That wallet address is already linked to another account." },
        { status: 409 }
      );
    }
    throw err;
  }
}
