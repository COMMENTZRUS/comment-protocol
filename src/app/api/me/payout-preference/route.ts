import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import {
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";

export async function GET(req: Request) {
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

export async function PATCH(req: Request) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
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
      return NextResponse.json({ error: "Invalid Solana wallet address." }, { status: 400 });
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
    data.ethWalletAddress = eth;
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
