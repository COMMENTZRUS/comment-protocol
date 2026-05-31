#!/usr/bin/env node
/** Copy production DATABASE_URL to Preview/testing via Vercel CLI (requires logged-in vercel). */
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(process.argv[2] || "../comment-protocol");
const tmp = path.join(os.tmpdir(), "cp-db-url.mjs");
fs.writeFileSync(tmp, `console.log(process.env.DATABASE_URL||"")`);
const dbUrl = execSync(`cmd /c "cd /d ${repo} && vercel env run -e production -- node ${tmp}"`, {
  encoding: "utf8",
}).trim();
if (!dbUrl || dbUrl.length < 20) {
  console.error("Could not read DATABASE_URL from Vercel production");
  process.exit(1);
}
execSync(
  `cd /d "${repo}" && vercel env add DATABASE_URL preview testing --value "${dbUrl.replace(/"/g, '\\"')}" --yes`,
  { stdio: "inherit", shell: "cmd.exe" },
);
console.log("DATABASE_URL copied to Preview (testing branch)");
