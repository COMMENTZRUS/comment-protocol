import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { normalizePodcastUrl, podcastEmbedUrl } from "@/lib/podcast-link";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const MAX_TITLE = 140;

export async function GET(req: NextRequest) {
  const qUrl = req.nextUrl.searchParams.get("url");
  if (qUrl) {
    const normalized = normalizePodcastUrl(qUrl);
    if (!normalized) {
      return NextResponse.json({ error: "Invalid URL" }, { status: 400 });
    }
    const row = await prisma.podcast.findUnique({ where: { sourceUrl: normalized } });
    return NextResponse.json({ podcast: row });
  }

  const rows = await prisma.podcast.findMany({
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return NextResponse.json({ podcasts: rows });
}

export async function POST(req: NextRequest) {
  const ipRl = await checkRateLimit(`podcasts:create:ip:${getClientIp(req)}`, 15, 60);
  if (!ipRl.allowed) {
    return rateLimitResponse(ipRl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userRl = await checkRateLimit(`podcasts:create:user:${user.id}`, 10, 60);
  if (!userRl.allowed) {
    return rateLimitResponse(userRl.retryAfterSeconds);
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
  const payload = body as { url?: unknown; title?: unknown };
  if (typeof payload.url !== "string") {
    return NextResponse.json({ error: "Expected { url: string }" }, { status: 400 });
  }
  const normalized = normalizePodcastUrl(payload.url);
  if (!normalized) {
    return NextResponse.json({ error: "Invalid URL" }, { status: 400 });
  }
  const embedUrl = podcastEmbedUrl(normalized);
  if (!embedUrl) {
    return NextResponse.json(
      { error: "Unsupported link. Use HTTPS YouTube, Vimeo, Spotify, or SoundCloud links." },
      { status: 400 }
    );
  }
  const title = typeof payload.title === "string" ? payload.title.trim().slice(0, MAX_TITLE) : "";

  const existing = await prisma.podcast.findUnique({ where: { sourceUrl: normalized } });
  if (existing) {
    return NextResponse.json({ podcast: existing, existed: true });
  }

  try {
    const created = await prisma.podcast.create({
      data: {
        sourceUrl: normalized,
        embedUrl,
        title,
      },
    });
    return NextResponse.json({ podcast: created, existed: false }, { status: 201 });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json({ error: "Podcast already exists" }, { status: 409 });
    }
    throw err;
  }
}
