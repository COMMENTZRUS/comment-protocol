import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { parseJsonObject } from "@/lib/api-helpers";
import { apexHostCandidates } from "@/lib/hostname";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  computeDomainVerificationToken,
  normalizeSponsorApex,
  verifyDomainDnsTxt,
} from "@/lib/domain-sponsor";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`sponsors:verify:${getClientIp(req)}`, 10, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json(
      { error: "Sign in with Privy to verify domain ownership." },
      { status: 401 }
    );
  }

  const body = await parseJsonObject(req);
  if (!body) {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const rawHost = typeof body.hostname === "string" ? body.hostname : "";
  const apex = normalizeSponsorApex(rawHost);
  if (!apex) {
    return NextResponse.json(
      { error: "Enter a valid public domain name." },
      { status: 400 }
    );
  }

  const expectedToken = computeDomainVerificationToken(apex, user.id);
  const dnsResult = await verifyDomainDnsTxt(apex, expectedToken);

  if (!dnsResult.matched) {
    return NextResponse.json(
      {
        ok: false,
        verified: false,
        hostname: apex,
        error: `TXT record not found yet. Publish "${dnsResult.expectedValue}" on _commentprotocol.${apex} (or ${apex}) and retry after DNS propagates.`,
        expectedValue: dnsResult.expectedValue,
        checkedHosts: dnsResult.checkedHosts,
      },
      { status: 200 }
    );
  }

  const candidates = apexHostCandidates(apex);
  let domain = await prisma.domain.findFirst({
    where: { hostname: { in: candidates } },
    orderBy: { createdAt: "asc" },
  });
  if (!domain) {
    try {
      domain = await prisma.domain.create({
        data: {
          hostname: apex,
          pool: { create: {} },
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        domain = await prisma.domain.findFirst({
          where: { hostname: { in: candidates } },
          orderBy: { createdAt: "asc" },
        });
      } else {
        throw err;
      }
    }
  }
  if (!domain) {
    return NextResponse.json(
      { error: "Could not resolve domain record. Please retry." },
      { status: 500 }
    );
  }

  const now = new Date();
  let sponsor;
  const existing = await prisma.domainSponsor.findFirst({
    where: {
      OR: [{ hostname: apex }, { domainId: domain.id }],
    },
  });

  if (existing) {
    sponsor = await prisma.domainSponsor.update({
      where: { id: existing.id },
      data: {
        hostname: apex,
        domainId: domain.id,
        ownerUserId: user.id,
        verificationToken: expectedToken,
        verified: true,
        verifiedAt: now,
      },
    });
  } else {
    try {
      sponsor = await prisma.domainSponsor.create({
        data: {
          domainId: domain.id,
          hostname: apex,
          ownerUserId: user.id,
          verificationToken: expectedToken,
          verified: true,
          verifiedAt: now,
          brandName: apex,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        const raced = await prisma.domainSponsor.findFirst({
          where: { OR: [{ hostname: apex }, { domainId: domain.id }] },
        });
        if (!raced) {
          return NextResponse.json(
            { error: "Sponsor verification conflict. Please retry." },
            { status: 409 }
          );
        }
        sponsor = await prisma.domainSponsor.update({
          where: { id: raced.id },
          data: {
            hostname: apex,
            domainId: domain.id,
            ownerUserId: user.id,
            verificationToken: expectedToken,
            verified: true,
            verifiedAt: now,
          },
        });
      } else {
        throw err;
      }
    }
  }

  return NextResponse.json({
    ok: true,
    verified: true,
    matchedHost: dnsResult.matchedHost,
    hostname: apex,
    domainHostname: domain.hostname,
    sponsor: {
      id: sponsor.id,
      hostname: sponsor.hostname,
      domainHostname: domain.hostname,
      verified: sponsor.verified,
      verifiedAt: sponsor.verifiedAt?.toISOString() ?? null,
      brandName: sponsor.brandName,
      description: sponsor.description,
      ctaLabel: sponsor.ctaLabel,
      ctaUrl: sponsor.ctaUrl,
      pinnedNote: sponsor.pinnedNote,
    },
  });
}
