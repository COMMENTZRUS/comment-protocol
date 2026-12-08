import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import {
  normalizeSponsorApex,
  sanitizeSponsorProfileInput,
} from "@/lib/domain-sponsor";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ hostname: string }> }
) {
  const { hostname: raw } = await context.params;
  const apex = normalizeSponsorApex(decodeURIComponent(raw));
  if (!apex) {
    return NextResponse.json({ error: "Invalid hostname." }, { status: 400 });
  }

  const sponsor = await prisma.domainSponsor.findUnique({
    where: { hostname: apex },
    include: {
      domain: { select: { hostname: true } },
      owner: { select: { username: true } },
    },
  });

  if (!sponsor || !sponsor.verified) {
    return NextResponse.json({ sponsor: null });
  }

  return NextResponse.json({
    sponsor: {
      id: sponsor.id,
      hostname: sponsor.hostname,
      domainHostname: sponsor.domain.hostname,
      brandName: sponsor.brandName || sponsor.hostname,
      description: sponsor.description,
      ctaLabel: sponsor.ctaLabel,
      ctaUrl: sponsor.ctaUrl,
      pinnedNote: sponsor.pinnedNote,
      verifiedAt: sponsor.verifiedAt?.toISOString() ?? null,
      ownerUsername: sponsor.owner.username,
    },
  });
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ hostname: string }> }
) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  }

  const { hostname: raw } = await context.params;
  const apex = normalizeSponsorApex(decodeURIComponent(raw));
  if (!apex) {
    return NextResponse.json({ error: "Invalid hostname." }, { status: 400 });
  }

  const existing = await prisma.domainSponsor.findUnique({
    where: { hostname: apex },
    include: { domain: { select: { hostname: true } } },
  });

  if (!existing || !existing.verified) {
    return NextResponse.json(
      { error: "Domain must be DNS-verified before editing its sponsor profile." },
      { status: 404 }
    );
  }
  if (existing.ownerUserId !== user.id) {
    return NextResponse.json(
      { error: "Only the verified DNS owner of this domain can edit its sponsor profile." },
      { status: 403 }
    );
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const clean = sanitizeSponsorProfileInput(body);
  if (!clean.ok) {
    return NextResponse.json({ error: clean.error }, { status: 400 });
  }

  const updated = await prisma.domainSponsor.update({
    where: { id: existing.id },
    data: clean.data,
  });

  return NextResponse.json({
    ok: true,
    sponsor: {
      id: updated.id,
      hostname: updated.hostname,
      domainHostname: existing.domain.hostname,
      brandName: updated.brandName,
      description: updated.description,
      ctaLabel: updated.ctaLabel,
      ctaUrl: updated.ctaUrl,
      pinnedNote: updated.pinnedNote,
      verified: updated.verified,
      verifiedAt: updated.verifiedAt?.toISOString() ?? null,
    },
  });
}
