import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { parseJsonObject } from "@/lib/api-helpers";
import { apexHostCandidates } from "@/lib/hostname";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  computeDomainVerificationToken,
  normalizeSponsorApex,
  validateSponsorCtaUrl,
  verifyDomainDnsTxt,
} from "@/lib/domain-sponsor";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`sponsors:verify:${getClientIp(req)}`, 10, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const authHeader = req.headers.get("authorization");
  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse();
  }
  const user = await getAuthedPrivyUser(authHeader);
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

  // L-V4-05: If an optional ctaUrl is included in the verify payload, validate it strictly against apex.
  if (typeof body.ctaUrl === "string" && body.ctaUrl.trim()) {
    const ctaCheck = validateSponsorCtaUrl(body.ctaUrl, apex);
    if (!ctaCheck.ok) {
      return NextResponse.json({ error: ctaCheck.error }, { status: 400 });
    }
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
  const now = new Date();

  try {
    // H-V4-31: Atomically resolve/create Domain + RewardPool + DomainSponsor inside a
    // single transaction serialized per apex hostname to prevent concurrent verify races.
    const { domain, sponsor } = await prisma.$transaction(
      async (tx) => {
        if (typeof tx.$executeRaw === "function") {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sponsor:${apex}`}))`;
        }

        let dom = await tx.domain.findFirst({
          where: { hostname: { in: candidates } },
          orderBy: { createdAt: "asc" },
        });
        if (!dom) {
          dom = await tx.domain.create({
            data: {
              hostname: apex,
              pool: { create: {} },
            },
          });
        } else {
          await tx.rewardPool.upsert({
            where: { domainId: dom.id },
            create: { domainId: dom.id },
            update: {},
          });
        }

        const existing = await tx.domainSponsor.findFirst({
          where: {
            OR: [{ hostname: apex }, { domainId: dom.id }],
          },
        });

        let savedSponsor;
        if (existing) {
          const isOwnershipTransfer = existing.ownerUserId !== user.id;
          savedSponsor = await tx.domainSponsor.update({
            where: { id: existing.id },
            data: {
              hostname: apex,
              domainId: dom.id,
              ownerUserId: user.id,
              verificationToken: expectedToken,
              verified: true,
              verifiedAt: now,
              // Reset stale profile/CTA fields on verified ownership transfer so the
              // previous owner's banner/CTA cannot persist under the new DNS owner.
              ...(isOwnershipTransfer
                ? {
                    brandName: apex,
                    description: "",
                    ctaLabel: "",
                    ctaUrl: "",
                    pinnedNote: "",
                  }
                : {}),
            },
          });
        } else {
          savedSponsor = await tx.domainSponsor.create({
            data: {
              domainId: dom.id,
              hostname: apex,
              ownerUserId: user.id,
              verificationToken: expectedToken,
              verified: true,
              verifiedAt: now,
              brandName: apex,
            },
          });
        }

        return { domain: dom, sponsor: savedSponsor };
      },
      { timeout: 10_000 }
    );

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
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json(
        { error: "Sponsor verification conflict. Please retry." },
        { status: 409 }
      );
    }
    throw err;
  }
}
