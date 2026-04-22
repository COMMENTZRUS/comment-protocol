import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";

export const dynamic = "force-dynamic";

const MAX_TITLE = 140;
const MAX_IMAGE_URL = 2048;
const ETH_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const ADMIN_PRIVY_DID = "system:memes-admin";
const HN_GRAVITY = 1.8;
const HN_TIME_OFFSET_HOURS = 2;

const SEEDED_MEMES: Array<{ title: string; imageUrl: string }> = [
  { title: "Comment Protocol Chaos", imageUrl: "/memes/meme-1.jpg" },
  { title: "Bold Strategy Cotton", imageUrl: "/memes/meme-2.jpg" },
  { title: "Shitposting vs Griftposting", imageUrl: "/memes/meme-3.jpg" },
  { title: "Human Commentary", imageUrl: "/memes/meme-4.png" },
  { title: "Real Work", imageUrl: "/memes/meme-5.png" },
];

async function ensureSeedMemes() {
  const admin = await prisma.user.upsert({
    where: { privyDid: ADMIN_PRIVY_DID },
    create: { privyDid: ADMIN_PRIVY_DID, username: "admin-memes" },
    update: {},
  });

  for (const entry of SEEDED_MEMES) {
    const existing = await prisma.meme.findFirst({
      where: { title: entry.title },
      select: { id: true },
    });
    if (!existing) {
      await prisma.meme.create({
        data: {
          userId: admin.id,
          title: entry.title,
          imageUrl: entry.imageUrl,
        },
      });
      continue;
    }
    await prisma.meme.update({
      where: { id: existing.id },
      data: { imageUrl: entry.imageUrl },
    });
  }
}

function hnRank(score: number, createdAt: Date, nowMs: number): number {
  const ageHours = Math.max(0, (nowMs - createdAt.getTime()) / 3_600_000);
  const points = Math.max(1, score);
  return (points - 1) / Math.pow(ageHours + HN_TIME_OFFSET_HOURS, HN_GRAVITY);
}

export async function GET() {
  await ensureSeedMemes();

  const seededTitles = SEEDED_MEMES.map((entry) => entry.title);
  const memes = await prisma.meme.findMany({
    where: { title: { in: seededTitles } },
    include: { user: true },
  });
  const nowMs = Date.now();
  const rankedMemes = [...memes].sort(
    (a, b) => hnRank(b.score, b.createdAt, nowMs) - hnRank(a.score, a.createdAt, nowMs)
  );

  return NextResponse.json({
    memes: rankedMemes.map((meme) => ({
      id: meme.id,
      title: meme.title,
      imageUrl: meme.imageUrl,
      authorWalletAddress: meme.authorWalletAddress,
      score: meme.score,
      createdAt: meme.createdAt.toISOString(),
      authorLabel: meme.user.username ?? "anon",
      authorUsername: meme.user.username ?? null,
    })),
  });
}

export async function POST(req: NextRequest) {
  const authedUser = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authedUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  const payload = body as {
    title?: unknown;
    imageUrl?: unknown;
    authorWalletAddress?: unknown;
  };
  if (typeof payload.title !== "string" || typeof payload.imageUrl !== "string") {
    return NextResponse.json(
      { error: "Expected { title: string, imageUrl: string }" },
      { status: 400 }
    );
  }

  const title = payload.title.trim();
  const imageUrl = payload.imageUrl.trim();
  const authorWalletAddressRaw =
    typeof payload.authorWalletAddress === "string"
      ? payload.authorWalletAddress.trim()
      : "";
  const authorWalletAddress = authorWalletAddressRaw || null;
  if (title.length === 0 || title.length > MAX_TITLE) {
    return NextResponse.json(
      { error: `Title must be 1-${MAX_TITLE} characters` },
      { status: 400 }
    );
  }
  if (imageUrl.length === 0 || imageUrl.length > MAX_IMAGE_URL) {
    return NextResponse.json(
      { error: `imageUrl must be 1-${MAX_IMAGE_URL} characters` },
      { status: 400 }
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(imageUrl);
  } catch {
    return NextResponse.json({ error: "imageUrl must be a valid URL" }, { status: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return NextResponse.json({ error: "imageUrl must be http(s)" }, { status: 400 });
  }
  if (authorWalletAddress && !ETH_ADDRESS_RE.test(authorWalletAddress)) {
    return NextResponse.json(
      { error: "authorWalletAddress must be a valid EVM address" },
      { status: 400 }
    );
  }

  const meme = await prisma.meme.create({
    data: {
      userId: authedUser.id,
      title,
      imageUrl,
      authorWalletAddress,
    },
  });

  return NextResponse.json({ id: meme.id }, { status: 201 });
}

