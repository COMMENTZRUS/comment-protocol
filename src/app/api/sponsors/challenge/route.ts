import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import {
  computeDomainVerificationToken,
  formatTxtRecordValue,
  getTxtRecordHosts,
  normalizeSponsorApex,
} from "@/lib/domain-sponsor";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json(
      { error: "Sign in with Privy to claim a domain." },
      { status: 401 }
    );
  }

  let body: { hostname?: unknown } = {};
  try {
    body = (await req.json()) as { hostname?: unknown };
  } catch {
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

  const candidates = [apex, `www.${apex}`];
  let domain = await prisma.domain.findFirst({
    where: { hostname: { in: candidates } },
    orderBy: { createdAt: "asc" },
  });

  if (!domain) {
    domain = await prisma.domain.create({
      data: {
        hostname: apex,
        pool: { create: {} },
      },
    });
  }

  const token = computeDomainVerificationToken(apex, user.id);
  const [txtHost, fallbackTxtHost] = getTxtRecordHosts(apex);
  const txtValue = formatTxtRecordValue(token);

  const existing = await prisma.domainSponsor.findFirst({
    where: {
      OR: [{ hostname: apex }, { domainId: domain.id }],
    },
  });

  let verified = false;
  let isOwner = false;
  let alreadyClaimedByOther = false;

  if (!existing) {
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
  } else if (existing.ownerUserId === user.id) {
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

  return NextResponse.json({
    hostname: apex,
    domainHostname: domain.hostname,
    txtHost,
    fallbackTxtHost,
    txtValue,
    verified,
    isOwner,
    alreadyClaimedByOther,
  });
}
