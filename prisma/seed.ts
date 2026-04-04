import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const SEED_DOMAINS = [
  "commentprotocol.com",
  "theblockcrypto.com",
  "harvard.edu",
  "toscanlicecream.com",
  "solana.com",
  "sugarfish.com",
  "pump.fun",
  "nike.com",
  "uniswap.com",
];

async function main() {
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
