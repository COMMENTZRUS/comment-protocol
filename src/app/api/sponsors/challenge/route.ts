import { NextRequest, NextResponse } from "next/server";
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

  const authHeader = req.headers.get("authorization");
  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse();
  }
  const user = await getAuthedPrivyUser(authHeader);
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
          "Enter a valid public domain name (e.g. yoursite.com). Localhost, IP addresses, and shared hosting suffixes cannot be claimed.",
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

  const existing = await prisma.domainSponsor.findFirst({
    where: domain
      ? { OR: [{ hostname: apex }, { domainId: domain.id }] }
      : { hostname: apex },
  });

  // L-V4-05: Never insert an unverified DomainSponsor row on challenge (prevents global
  // squatting before DNS proof). Only treat the domain as claimed by another user when
  // `existing.verified === true && existing.ownerUserId !== user.id`.
  let verified = false;
  let isOwner = true;
  let alreadyClaimedByOther = false;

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
    } else if (existing.verified) {
      isOwner = false;
      verified = false;
      alreadyClaimedByOther = true;
    } else {
      // Unverified legacy row from another user does NOT block the legitimate owner.
      isOwner = true;
      verified = false;
      alreadyClaimedByOther = false;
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
