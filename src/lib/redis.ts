import Redis from "ioredis";

export type RedisBackend = "upstash" | "ioredis";

export interface UnifiedRedisPipeline {
  get(key: string): UnifiedRedisPipeline;
  set(
    key: string,
    value: string,
    ...args: Array<string | number>
  ): UnifiedRedisPipeline;
  del(...keys: string[]): UnifiedRedisPipeline;
  incr(key: string): UnifiedRedisPipeline;
  expire(key: string, seconds: number, mode?: "NX" | "XX" | "GT" | "LT"): UnifiedRedisPipeline;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

export interface UnifiedRedisClient {
  readonly backend: RedisBackend;
  get(key: string): Promise<string | null>;
  mget(...keys: string[]): Promise<Array<string | null>>;
  set(
    key: string,
    value: string,
    ...args: Array<string | number>
  ): Promise<"OK" | null>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  eval(
    script: string,
    numkeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
  ping(): Promise<string>;
  pipeline(): UnifiedRedisPipeline;
  multi?(): UnifiedRedisPipeline;
}

const UPSTASH_TIMEOUT_MS = 1_500;

const INCR_WITH_EXPIRE_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 or redis.call('TTL', KEYS[1]) == -1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return count
`;

type CachedRedisSingleton = {
  configKey: string;
  client: UnifiedRedisClient | null;
  disconnect?: () => void;
};

const globalForRedis = globalThis as unknown as {
  __unifiedRedis?: CachedRedisSingleton;
};

function getUpstashRestConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim().replace(/\/+$/, "");
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) return null;
  if (process.env.NODE_ENV === "production" && !url.startsWith("https://")) {
    return null;
  }
  if (!url.startsWith("https://") && !url.startsWith("http://")) {
    return null;
  }
  try {
    const parsed = new URL(url);
    if (!parsed.hostname) return null;
  } catch {
    return null;
  }
  return { url, token };
}

/**
 * Returns true when Upstash/Redis env vars are explicitly configured but malformed/invalid
 * (e.g. `UPSTASH_REDIS_REST_URL` set without `https://` in production or missing token),
 * so fail-closed callers never silently fall back to per-isolate memory (M-2).
 */
export function isRedisEnvConfiguredButInvalid(): boolean {
  const rawUpstashUrl = process.env.UPSTASH_REDIS_REST_URL?.trim() ?? "";
  const rawUpstashToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim() ?? "";
  if (rawUpstashUrl || rawUpstashToken) {
    return getUpstashRestConfig() === null;
  }
  const rawRedisUrl = process.env.REDIS_URL?.trim() ?? "";
  if (rawRedisUrl) {
    return getRedis() === null;
  }
  return false;
}

function createUpstashRestClient(config: {
  url: string;
  token: string;
}): UnifiedRedisClient {
  const execCommand = async (command: Array<string | number>): Promise<unknown> => {
    const res = await fetch(config.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command.map((part) => String(part))),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(UPSTASH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Upstash REST HTTP ${res.status}`);
    }
    const body = (await res.json()) as { result?: unknown; error?: string };
    if (body.error) {
      throw new Error(body.error);
    }
    return body.result;
  };

  const execBatch = async (
    endpoint: "/pipeline" | "/multi-exec",
    commands: Array<Array<string | number>>,
  ): Promise<Array<[Error | null, unknown]>> => {
    if (commands.length === 0) return [];
    const res = await fetch(`${config.url}${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commands.map((cmd) => cmd.map((part) => String(part)))),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(UPSTASH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Upstash REST ${endpoint} HTTP ${res.status}`);
    }
    const body = (await res.json()) as Array<{ result?: unknown; error?: string }>;
    if (!Array.isArray(body)) {
      throw new Error(`Unexpected Upstash REST ${endpoint} response`);
    }
    return body.map((entry) => [
      entry?.error ? new Error(entry.error) : null,
      entry?.result ?? null,
    ]);
  };

  const makeUpstashBatch = (endpoint: "/pipeline" | "/multi-exec"): UnifiedRedisPipeline => {
    const commands: Array<Array<string | number>> = [];
    const pipe: UnifiedRedisPipeline = {
      get(key: string) {
        commands.push(["GET", key]);
        return pipe;
      },
      set(key: string, value: string, ...args: Array<string | number>) {
        commands.push(["SET", key, value, ...args]);
        return pipe;
      },
      del(...keys: string[]) {
        if (keys.length > 0) commands.push(["DEL", ...keys]);
        return pipe;
      },
      incr(key: string) {
        commands.push(["INCR", key]);
        return pipe;
      },
      expire(key: string, seconds: number, mode?: "NX" | "XX" | "GT" | "LT") {
        const ttl = Math.max(1, Math.trunc(seconds));
        commands.push(mode ? ["EXPIRE", key, ttl, mode] : ["EXPIRE", key, ttl]);
        return pipe;
      },
      async exec() {
        return execBatch(endpoint, commands);
      },
    };
    return pipe;
  };

  return {
    backend: "upstash",

    async get(key: string): Promise<string | null> {
      const result = await execCommand(["GET", key]);
      return result === null || result === undefined ? null : String(result);
    },

    async mget(...keys: string[]): Promise<Array<string | null>> {
      if (keys.length === 0) return [];
      const result = await execCommand(["MGET", ...keys]);
      if (!Array.isArray(result)) {
        return keys.map(() => null);
      }
      return result.map((item) =>
        item === null || item === undefined ? null : String(item),
      );
    },

    async set(
      key: string,
      value: string,
      ...args: Array<string | number>
    ): Promise<"OK" | null> {
      const result = await execCommand(["SET", key, value, ...args]);
      return result === "OK" ? "OK" : null;
    },

    async del(...keys: string[]): Promise<number> {
      if (keys.length === 0) return 0;
      const result = await execCommand(["DEL", ...keys]);
      return Number(result) || 0;
    },

    async incr(key: string): Promise<number> {
      const result = await execCommand(["INCR", key]);
      return Number(result);
    },

    async expire(key: string, seconds: number): Promise<number> {
      const ttl = Math.max(1, Math.trunc(seconds));
      const result = await execCommand(["EXPIRE", key, ttl]);
      return Number(result) || 0;
    },

    async eval(
      script: string,
      numkeys: number,
      ...args: Array<string | number>
    ): Promise<unknown> {
      return execCommand(["EVAL", script, numkeys, ...args]);
    },

    async ping(): Promise<string> {
      const result = await execCommand(["PING"]);
      return typeof result === "string" ? result : "PONG";
    },

    pipeline(): UnifiedRedisPipeline {
      return makeUpstashBatch("/pipeline");
    },

    multi(): UnifiedRedisPipeline {
      return makeUpstashBatch("/multi-exec");
    },
  };
}

function wrapIoRedisPipeline(rawPipe: ReturnType<Redis["pipeline"]>): UnifiedRedisPipeline {
  const pipe: UnifiedRedisPipeline = {
    get(key: string) {
      rawPipe.get(key);
      return pipe;
    },
    set(key: string, value: string, ...args: Array<string | number>) {
      const setFn = rawPipe.set as unknown as (
        ...params: Array<string | number>
      ) => unknown;
      setFn.call(rawPipe, key, value, ...args);
      return pipe;
    },
    del(...keys: string[]) {
      if (keys.length > 0) rawPipe.del(...keys);
      return pipe;
    },
    incr(key: string) {
      rawPipe.incr(key);
      return pipe;
    },
    expire(key: string, seconds: number, mode?: "NX" | "XX" | "GT" | "LT") {
      const ttl = Math.max(1, Math.trunc(seconds));
      if (mode) {
        const expireFn = rawPipe.expire as unknown as (
          k: string,
          s: number,
          m: string,
        ) => unknown;
        expireFn.call(rawPipe, key, ttl, mode);
      } else {
        rawPipe.expire(key, ttl);
      }
      return pipe;
    },
    exec() {
      return rawPipe.exec();
    },
  };
  return pipe;
}

function createIoRedisClient(url: string): { client: UnifiedRedisClient; disconnect: () => void } | null {
  try {
    // H-3: Never combine `lazyConnect: true` + `enableOfflineQueue: false` (which rejects every
    // cold-start command immediately before handshake completes). Connect eagerly with a bounded
    // `commandTimeout: 1_000` so healthy cold starts succeed and dead Redis fails fast.
    const client = new Redis(url, {
      connectTimeout: 1_500,
      commandTimeout: 1_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: true,
      lazyConnect: false,
    });
    client.on("error", (err) => console.warn("[redis]", err.message));

    const unified: UnifiedRedisClient = {
      backend: "ioredis",

      get(key: string): Promise<string | null> {
        return client.get(key);
      },

      mget(...keys: string[]): Promise<Array<string | null>> {
        if (keys.length === 0) return Promise.resolve([]);
        return client.mget(...keys);
      },

      set(
        key: string,
        value: string,
        ...args: Array<string | number>
      ): Promise<"OK" | null> {
        const setFn = client.set as unknown as (
          ...params: Array<string | number>
        ) => Promise<"OK" | null>;
        return setFn.call(client, key, value, ...args);
      },

      del(...keys: string[]): Promise<number> {
        if (keys.length === 0) return Promise.resolve(0);
        return client.del(...keys);
      },

      incr(key: string): Promise<number> {
        return client.incr(key);
      },

      expire(key: string, seconds: number): Promise<number> {
        return client.expire(key, Math.max(1, Math.trunc(seconds)));
      },

      eval(
        script: string,
        numkeys: number,
        ...args: Array<string | number>
      ): Promise<unknown> {
        return client.eval(script, numkeys, ...args);
      },

      ping(): Promise<string> {
        return client.ping();
      },

      pipeline(): UnifiedRedisPipeline {
        return wrapIoRedisPipeline(client.pipeline());
      },

      multi(): UnifiedRedisPipeline {
        return wrapIoRedisPipeline(client.multi() as unknown as ReturnType<Redis["pipeline"]>);
      },
    };

    return {
      client: unified,
      disconnect: () => {
        try {
          client.disconnect();
        } catch {
          /* ignore disconnect errors */
        }
      },
    };
  } catch {
    return null;
  }
}

/**
 * Returns the unified Redis client:
 * 1. Upstash HTTP REST (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`) — zero TCP sockets on Vercel.
 * 2. Optional TCP `ioredis` (`REDIS_URL`) fallback ONLY when Upstash REST is not configured.
 */
export function getRedis(): UnifiedRedisClient | null {
  const upstash = getUpstashRestConfig();
  const redisUrl = upstash ? "" : (process.env.REDIS_URL?.trim() ?? "");
  const configKey = upstash
    ? `upstash:${upstash.url}\0${upstash.token}`
    : redisUrl
      ? `ioredis:${redisUrl}`
      : "none";

  if (globalForRedis.__unifiedRedis?.configKey === configKey) {
    return globalForRedis.__unifiedRedis.client;
  }

  // L-1: Cleanly disconnect any prior `ioredis` TCP client on config switch to prevent socket leaks.
  globalForRedis.__unifiedRedis?.disconnect?.();

  let client: UnifiedRedisClient | null = null;
  let disconnect: (() => void) | undefined;
  if (upstash) {
    client = createUpstashRestClient(upstash);
  } else if (redisUrl) {
    const created = createIoRedisClient(redisUrl);
    client = created?.client ?? null;
    disconnect = created?.disconnect;
  }

  globalForRedis.__unifiedRedis = { configKey, client, disconnect };
  return client;
}

export function resetRedisClientForTests(): void {
  globalForRedis.__unifiedRedis?.disconnect?.();
  globalForRedis.__unifiedRedis = undefined;
}

export async function redisGetJson<T>(key: string): Promise<T | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    const raw = await redis.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function redisSetJson(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  try {
    const ttl = Math.max(1, Math.trunc(ttlSeconds));
    const res = await redis.set(key, JSON.stringify(value), "EX", ttl);
    return res === "OK";
  } catch {
    return false;
  }
}

export async function redisSetNxEx(
  key: string,
  value: string,
  ttlSeconds: number,
): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  try {
    const ttl = Math.max(1, Math.trunc(ttlSeconds));
    const res = await redis.set(key, value, "EX", ttl, "NX");
    return res === "OK";
  } catch {
    return false;
  }
}

export async function redisDel(...keys: string[]): Promise<number> {
  if (keys.length === 0) return 0;
  const redis = getRedis();
  if (!redis) return 0;
  try {
    return await redis.del(...keys);
  } catch {
    return 0;
  }
}

export async function redisIncrWithExpire(
  key: string,
  ttlSeconds: number,
): Promise<number | null> {
  const redis = getRedis();
  if (!redis) return null;
  const ttl = Math.max(1, Math.trunc(ttlSeconds));
  try {
    const result = await redis.eval(INCR_WITH_EXPIRE_LUA, 1, key, String(ttl));
    const num = Number(result);
    return Number.isFinite(num) ? num : null;
  } catch {
    // L-1: Atomic MULTI/EXEC fallback (`INCR` + `EXPIRE ... NX`) so keys never leak without a TTL.
    try {
      if (typeof redis.multi === "function") {
        const res = await redis.multi().incr(key).expire(key, ttl, "NX").exec();
        if (Array.isArray(res) && res.length >= 2) {
          const [incrErr, incrVal] = res[0];
          const [expErr] = res[1];
          if (!incrErr) {
            const count = Number(incrVal);
            if (Number.isFinite(count)) {
              if (expErr && count === 1) {
                await redis.expire(key, ttl).catch(() => {});
              }
              return count;
            }
          }
        }
      }
      return null;
    } catch {
      return null;
    }
  }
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
