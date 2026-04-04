import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { normalizeHostnameInput } from "@/lib/hostname";

export async function GET() {
  const domains = await prisma.domain.findMany({
    orderBy: { hostname: "asc" },
    include: { pool: true },
  });
  return NextResponse.json(
    domains.map((d) => ({
      id: d.id,
      hostname: d.hostname,
      pool: d.pool
        ? {
            memberCount: d.pool.memberCount,
            commentCount: d.pool.commentCount,
            dailyDistributionBps: d.pool.dailyDistributionBps,
            prizePoolCents: d.pool.prizePoolCents,
          }
        : null,
    }))
  );
}

export async function POST(req: NextRequest) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (
    typeof body !== "object" ||
    body === null ||
    typeof (body as { hostname?: unknown }).hostname !== "string"
  ) {
    return NextResponse.json({ error: "Expected { hostname: string }" }, { status: 400 });
  }
  const host = normalizeHostnameInput((body as { hostname: string }).hostname);
  if (!host) {
    return NextResponse.json({ error: "Invalid hostname" }, { status: 400 });
  }

  const existing = await prisma.domain.findUnique({ where: { hostname: host } });
  if (existing) {
    return NextResponse.json({ error: "Domain already exists" }, { status: 409 });
  }

  const domain = await prisma.domain.create({
    data: {
      hostname: host,
      pool: {
        create: {
          memberCount: 0,
          commentCount: 0,
          dailyDistributionBps: 100,
          prizePoolCents: 0,
        },
      },
    },
    include: { pool: true },
  });

  return NextResponse.json(
    {
      id: domain.id,
      hostname: domain.hostname,
      pool: domain.pool,
    },
    { status: 201 }
  );
}
