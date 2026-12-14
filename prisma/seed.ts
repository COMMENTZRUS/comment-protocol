import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/** Test / demo domains first; run `npm run db:seed` with DATABASE_URL set (e.g. Neon). */
const SEED_DOMAINS = [
  "nike.com",
  "theblockcrypto.com",
  "commentprotocol.com",
  "harvard.edu",
  "toscanlicecream.com",
  "solana.com",
  "sugarfish.com",
  "pump.fun",
  "uniswap.com",
];

async function main() {
  await prisma.protocolApp.upsert({
    where: { id: "topnews" },
    create: { id: "topnews", name: "TopNews" },
    update: { name: "TopNews" },
  });
  await prisma.protocolApp.upsert({
    where: { id: "commentprotocol" },
    create: { id: "commentprotocol", name: "Comment Protocol" },
    update: { name: "Comment Protocol" },
  });
  await prisma.protocolApp.upsert({
    where: { id: "extension" },
    create: { id: "extension", name: "Browser Extension", tippingEnabled: true },
    update: { name: "Browser Extension" },
  });
  await prisma.protocolApp.upsert({
    where: { id: "ratemyvideo" },
    create: { id: "ratemyvideo", name: "RateMyVideo" },
    update: { name: "RateMyVideo" },
  });
  await prisma.protocolApp.upsert({
    where: { id: "streamy" },
    create: { id: "streamy", name: "Streamy" },
    update: { name: "Streamy" },
  });

  for (const hostname of SEED_DOMAINS) {
    const existing = await prisma.domain.findUnique({
      where: { hostname },
      include: { pool: true },
    });
    if (!existing) {
      await prisma.domain.create({
        data: {
          hostname,
          pool: {
            create: {
              memberCount: 100_000,
              commentCount: 578_546,
              dailyDistributionBps: 100,
              prizePoolCents: 25_365_768,
            },
          },
        },
      });
      continue;
    }
    if (!existing.pool) {
      await prisma.rewardPool.create({
        data: {
          domainId: existing.id,
          memberCount: 100_000,
          commentCount: 578_546,
          dailyDistributionBps: 100,
          prizePoolCents: 25_365_768,
        },
      });
    }
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch((e) => {
    console.error(e);
    prisma.$disconnect();
    process.exit(1);
  });
