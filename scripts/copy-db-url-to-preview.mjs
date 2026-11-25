#!/usr/bin/env node
/** Copy production DATABASE_URL to Preview/testing via Vercel CLI (requires logged-in vercel). */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ENV_NAME_RE = /^[A-Z0-9_]+$/;
const VAR_NAME = "DATABASE_URL";

if (!ENV_NAME_RE.test(VAR_NAME)) {
  console.error(`Invalid environment variable name: ${VAR_NAME}`);
  process.exit(1);
}

const repo = path.resolve(process.argv[2] || "../comment-protocol");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-db-url-"));
const tmpFile = path.join(tmpDir, "read-env.mjs");

let dbUrl = "";
try {
  fs.writeFileSync(
    tmpFile,
    `process.stdout.write(process.env[${JSON.stringify(VAR_NAME)}] ?? "");`,
    { mode: 0o600 },
  );
  const readRes = spawnSync(
    "vercel",
    ["env", "run", "-e", "production", "--", process.execPath, tmpFile],
    {
      cwd: repo,
      encoding: "utf8",
      shell: false,
    },
  );
  if (readRes.error) {
    throw readRes.error;
  }
  if (readRes.status !== 0) {
    console.error(readRes.stderr || `vercel env run failed with status ${readRes.status}`);
    process.exit(readRes.status || 1);
  }
  dbUrl = (readRes.stdout || "").trim();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

if (!dbUrl || dbUrl.length < 20) {
  console.error("Could not read DATABASE_URL from Vercel production");
  process.exit(1);
}

const addRes = spawnSync("vercel", ["env", "add", VAR_NAME, "preview", "testing", "--yes"], {
  cwd: repo,
  input: dbUrl,
  stdio: ["pipe", "inherit", "inherit"],
  encoding: "utf8",
  shell: false,
});
if (addRes.error) {
  throw addRes.error;
}
if (addRes.status !== 0) {
  process.exit(addRes.status || 1);
}
console.log("DATABASE_URL copied to Preview (testing branch)");
