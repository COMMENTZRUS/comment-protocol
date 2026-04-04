/**
 * Seed domains without the Prisma query engine (works on Windows ARM where
 * query_engine-windows.dll.node fails). Requires DATABASE_URL (e.g. Neon).
 */
import { neon } from "@neondatabase/serverless";
import { randomUUID } from "node:crypto";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("DATABASE_URL is required.");
  process.exit(1);
}

const sql = neon(DATABASE_URL);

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

const poolDefaults = {
  memberCount: 100_000,
  commentCount: 578_546,
  dailyDistributionBps: 100,
  prizePoolCents: 25_365_768,
};

function newId() {
  return randomUUID().replace(/-/g, "");
}

async function main() {
  for (const hostname of SEED_DOMAINS) {
    const found = await sql`SELECT id FROM "Domain" WHERE hostname = ${hostname}`;
    if (found.length === 0) {
      const domainId = newId();
      const poolId = newId();
      await sql`
        INSERT INTO "Domain" (id, hostname, "createdAt")
        VALUES (${domainId}, ${hostname}, NOW())
      `;
      await sql`
        INSERT INTO "RewardPool" (id, "domainId", "memberCount", "commentCount", "dailyDistributionBps", "prizePoolCents", "updatedAt")
        VALUES (
          ${poolId},
          ${domainId},
          ${poolDefaults.memberCount},
          ${poolDefaults.commentCount},
          ${poolDefaults.dailyDistributionBps},
          ${poolDefaults.prizePoolCents},
          NOW()
        )
      `;
      console.log("created domain + pool:", hostname);
      continue;
    }
    const domainId = found[0].id;
    const pool = await sql`SELECT id FROM "RewardPool" WHERE "domainId" = ${domainId}`;
    if (pool.length === 0) {
      const poolId = newId();
      await sql`
        INSERT INTO "RewardPool" (id, "domainId", "memberCount", "commentCount", "dailyDistributionBps", "prizePoolCents", "updatedAt")
        VALUES (
          ${poolId},
          ${domainId},
          ${poolDefaults.memberCount},
          ${poolDefaults.commentCount},
          ${poolDefaults.dailyDistributionBps},
          ${poolDefaults.prizePoolCents},
          NOW()
        )
      `;
      console.log("added pool for existing domain:", hostname);
    } else {
      console.log("already seeded:", hostname);
    }
  }
  console.log("Seed finished.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
