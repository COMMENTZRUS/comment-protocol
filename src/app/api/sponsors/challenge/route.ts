import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { parseJsonObject } from "@/lib/api-helpers";
import { apexHostCandidates } from "@/lib/hostname";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  computeDomainVerificationToken,
  formatTxtRecordValue,
  getTxtRecordHosts,
  normalizeSponsorApex,
} from "@/lib/domain-sponsor";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`sponsors:challenge:${getClientIp(req)}`, 15, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json(
      { error: "Sign in with Privy to claim a domain." },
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
      {
        error:
          "Enter a valid public domain name (e.g. yoursite.com). Localhost and IP addresses cannot be claimed.",
      },
      { status: 400 }
    );
  }

  const candidates = apexHostCandidates(apex);
  const domain = await prisma.domain.findFirst({
    where: { hostname: { in: candidates } },
    orderBy: { createdAt: "asc" },
  });

  const token = computeDomainVerificationToken(apex, user.id);
  const [txtHost, fallbackTxtHost] = getTxtRecordHosts(apex);
  const txtValue = formatTxtRecordValue(token);

  let existing = await prisma.domainSponsor.findFirst({
    where: domain
      ? { OR: [{ hostname: apex }, { domainId: domain.id }] }
      : { hostname: apex },
  });

  let verified = false;
  let isOwner = false;
  let alreadyClaimedByOther = false;

  if (!existing) {
    if (domain) {
      // Only persist a pending DomainSponsor row if the Domain already exists.
      // Never create a Domain row before DNS ownership is proven.
      try {
        await prisma.domainSponsor.create({
          data: {
            domainId: domain.id,
            hostname: apex,
            ownerUserId: user.id,
            verificationToken: token,
            verified: false,
          },
        });
        isOwner = true;
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          existing = await prisma.domainSponsor.findFirst({
            where: { OR: [{ hostname: apex }, { domainId: domain.id }] },
          });
        } else {
          throw err;
        }
      }
    } else {
      isOwner = true;
    }
  }

  if (existing) {
    if (existing.ownerUserId === user.id) {
      isOwner = true;
      verified = existing.verified;
      if (existing.verificationToken !== token) {
        await prisma.domainSponsor.update({
          where: { id: existing.id },
          data: { verificationToken: token },
        });
      }
    } else {
      // Another user has a row (pending or verified). Never clobber it before DNS proof succeeds.
      alreadyClaimedByOther = existing.verified;
    }
  }

  return NextResponse.json({
    hostname: apex,
    domainHostname: domain?.hostname ?? apex,
    txtHost,
    fallbackTxtHost,
    txtValue,
    verified,
    isOwner,
    alreadyClaimedByOther,
  });
}
