import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import {
  verifyPrivyUserOwnsEvmWallet,
  verifyPrivyUserOwnsSolanaWallet,
} from "@/lib/privy";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`payout-pref:get:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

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
  const ipRl = await checkRateLimit(`payout-pref:patch:${getClientIp(req)}`, 20, 60);
  if (!ipRl.allowed) {
    return rateLimitResponse(ipRl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userRl = await checkRateLimit(`payout-pref:patch:user:${user.id}`, 15, 60);
  if (!userRl.allowed) {
    return rateLimitResponse(userRl.retryAfterSeconds);
  }

  let body: {
    preferredPayoutChain?: string;
    walletAddress?: string | null;
    ethWalletAddress?: string | null;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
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

  if (typeof body.walletAddress === "string" && body.walletAddress.trim()) {
    const sol = body.walletAddress.trim();
    if (!isValidSolanaAddress(sol)) {
      return NextResponse.json(
        { error: "Invalid Solana wallet address." },
        { status: 400 }
      );
    }
    const ownsSol = await verifyPrivyUserOwnsSolanaWallet(user.privyDid, sol);
    if (!ownsSol) {
      return NextResponse.json(
        {
          error:
            "That Solana wallet is not linked to your authenticated Privy account. Connect it via Privy first.",
        },
        { status: 403 }
      );
    }
    data.walletAddress = sol;
  }

  if (typeof body.ethWalletAddress === "string" && body.ethWalletAddress.trim()) {
    const eth = body.ethWalletAddress.trim().toLowerCase();
    if (!isValidEthAddress(eth)) {
      return NextResponse.json(
        { error: "Invalid Ethereum wallet address (must start with 0x)." },
        { status: 400 }
      );
    }
    const ownsEth = await verifyPrivyUserOwnsEvmWallet(user.privyDid, eth);
    if (!ownsEth) {
      return NextResponse.json(
        {
          error:
            "That Ethereum wallet is not linked to your authenticated Privy account. Connect it via Privy first.",
        },
        { status: 403 }
      );
    }
    data.ethWalletAddress = eth;
  }

  if (Object.keys(data).length === 0) {
    return NextResponse.json({
      ok: true,
      walletAddress: user.walletAddress,
      ethWalletAddress: user.ethWalletAddress,
      preferredPayoutChain: user.preferredPayoutChain,
    });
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
    console.error("[api/me/payout-preference] update failed:", err);
    return NextResponse.json(
      { error: "Could not save payout preference." },
      { status: 500 }
    );
  }
}
