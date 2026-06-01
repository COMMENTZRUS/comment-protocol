#!/usr/bin/env node
/** Copy selected production env vars to Preview/testing via Vercel CLI. */
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(process.argv[2] || process.cwd());
const vars = (process.argv[3] || "NEXT_PUBLIC_PRIVY_APP_ID,PRIVY_APP_SECRET,CORS_ALLOWED_ORIGINS,COMMITTER_CRON_SECRET")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);

function readProd(name) {
  const tmp = path.join(os.tmpdir(), `cp-env-${name}.mjs`);
  fs.writeFileSync(tmp, `console.log(process.env.${name} ?? "")`);
  const value = execSync(`cmd /c "cd /d ${repo} && vercel env run production -- node ${tmp}"`, {
    encoding: "utf8",
  }).trim();
  fs.unlinkSync(tmp);
  return value;
}

for (const name of vars) {
  const value = readProd(name);
  if (!value) {
    console.warn(`Skip ${name}: empty in production`);
    continue;
  }
  const escaped = value.replace(/"/g, '\\"');
  execSync(
    `cd /d "${repo}" && vercel env add ${name} preview testing --value "${escaped}" --yes`,
    { stdio: "inherit", shell: "cmd.exe" },
  );
  console.log(`${name} copied to Preview (testing)`);
}
