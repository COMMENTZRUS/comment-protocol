/**
 * Seed domains without the Prisma query engine (works on Windows ARM where
 * query_engine-windows.dll.node fails). Requires DATABASE_URL (e.g. Neon)
 * and explicit opt-in via ALLOW_DEV_SEED=true in non-production environments.
 */
import { randomUUID } from "node:crypto";

if (process.env.ALLOW_DEV_SEED !== "true" || process.env.NODE_ENV === "production") {
  console.error(
    "Refusing to run dev seed script. Set ALLOW_DEV_SEED=true with NODE_ENV !== 'production'.",
  );
  process.exit(1);
}

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("DATABASE_URL is required.");
  process.exit(1);
}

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
  memberCount: 0,
  commentCount: 0,
  dailyDistributionBps: 100,
  prizePoolCents: 0,
};

function newId() {
  return randomUUID().replace(/-/g, "");
}

async function main() {
  let neon;
  try {
    ({ neon } = await import("@neondatabase/serverless"));
  } catch {
    console.error(
      "Optional package '@neondatabase/serverless' is not installed. Run with `npx -p @neondatabase/serverless node scripts/seed-domains-neon.mjs` or use `npm run db:seed`.",
    );
    process.exit(1);
  }
  const sql = neon(DATABASE_URL);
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
