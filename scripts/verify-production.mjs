#!/usr/bin/env node
/**
 * Smoke-check production comment-protocol + TopNews API.
 * Usage: node scripts/verify-production.mjs
 */
const CP_BASE = process.env.COMMENT_PROTOCOL_URL || "https://commentprotocol.com";
const TN_API = process.env.TOPNEWS_API_URL || "https://topnews-api-production.up.railway.app";

async function check(name, url, init) {
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    let body = text;
    try {
      body = JSON.stringify(JSON.parse(text));
    } catch {
      /* keep raw */
    }
    const ok = res.ok;
    console.log(`${ok ? "OK" : "FAIL"} ${name}: ${res.status} ${body.slice(0, 120)}`);
    return ok;
  } catch (err) {
    console.log(`FAIL ${name}:`, err.message);
    return false;
  }
}

let passed = 0;
let total = 0;
async function run(name, url, init) {
  total += 1;
  if (await check(name, url, init)) passed += 1;
}

await run("TopNews-API health", `${TN_API}/health`);
await run(
  "threads/counts",
  `${CP_BASE}/api/v1/threads/counts`,
  {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadIds: ["verify-production"] }),
  },
);
await run(
  "topnews recent",
  `${CP_BASE}/api/v1/apps/topnews/comments/recent?limit=3`,
);
await run("TopNews site", "https://topnews.network");

console.log(`\n${passed}/${total} checks passed`);
process.exit(passed === total ? 0 : 1);
