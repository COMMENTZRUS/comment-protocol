import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";

export async function GET(req: NextRequest) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const votes = await prisma.memeVote.findMany({
    where: { userId: user.id },
    select: { memeId: true },
  });
  return NextResponse.json({ memeIds: votes.map((v) => v.memeId) });
}
