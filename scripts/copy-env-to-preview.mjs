#!/usr/bin/env node
/** Copy selected production env vars to Preview/testing via Vercel CLI. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ENV_NAME_RE = /^[A-Z0-9_]+$/;

const repo = path.resolve(process.argv[2] || process.cwd());
const vars = (
  process.argv[3] ||
  "NEXT_PUBLIC_PRIVY_APP_ID,PRIVY_APP_SECRET,CORS_ALLOWED_ORIGINS,COMMITTER_CRON_SECRET"
)
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);

for (const name of vars) {
  if (!ENV_NAME_RE.test(name)) {
    console.error(`Invalid environment variable name: ${name}`);
    process.exit(1);
  }
}

function readProd(name) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-env-"));
  const tmpFile = path.join(tmpDir, "read-env.mjs");
  try {
    fs.writeFileSync(
      tmpFile,
      `process.stdout.write(process.env[${JSON.stringify(name)}] ?? "");`,
      { mode: 0o600 },
    );
    const res = spawnSync(
      "vercel",
      ["env", "run", "-e", "production", "--", process.execPath, tmpFile],
      {
        cwd: repo,
        encoding: "utf8",
        shell: false,
      },
    );
    if (res.error) {
      throw res.error;
    }
    if (res.status !== 0) {
      throw new Error(res.stderr?.trim() || `vercel env run exited with status ${res.status}`);
    }
    return (res.stdout || "").trim();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

for (const name of vars) {
  const value = readProd(name);
  if (!value) {
    console.warn(`Skip ${name}: empty in production`);
    continue;
  }
  const addRes = spawnSync("vercel", ["env", "add", name, "preview", "testing", "--yes"], {
    cwd: repo,
    input: value,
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
  console.log(`${name} copied to Preview (testing)`);
}
