import Redis from "ioredis";

const globalForRedis = globalThis as unknown as { redis: Redis | null | undefined };

function createRedis(): Redis | null {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  try {
    const client = new Redis(url, { maxRetriesPerRequest: 1, lazyConnect: true });
    client.on("error", (err) => console.warn("[redis]", err.message));
    return client;
  } catch {
    return null;
  }
}

export function getRedis(): Redis | null {
  if (globalForRedis.redis === undefined) {
    globalForRedis.redis = createRedis();
  }
  return globalForRedis.redis;
}

export async function bumpDomainCommentCount(domainId: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.incr(`domain:${domainId}:comments`);
  } catch {
    /* optional cache */
  }
}
