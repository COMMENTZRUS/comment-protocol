function assert(condition, message) {
  if (!condition) throw new Error(message);
}

import fs from "node:fs";
import path from "node:path";

const THREAD_SCOPES = ["domain", "video", "market", "tx", "place", "star"];

function isThreadRef(value) {
  if (typeof value !== "object" || value === null) return false;
  return (
    typeof value.scope === "string" &&
    THREAD_SCOPES.includes(value.scope) &&
    typeof value.key === "string" &&
    value.key.trim().length > 0
  );
}

function normalizeCorrelationId(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  return value.slice(0, 128);
}

function resolveSharedSchema(name) {
  const contractsDir = process.env.COMMENTZRUS_CONTRACTS_DIR || path.resolve(process.cwd(), "../commentzrus-ecosystem-contracts");
  const schemaFile = path.join(contractsDir, "schemas", "v1", `${name}.schema.json`);
  if (!fs.existsSync(schemaFile)) return null;
  return JSON.parse(fs.readFileSync(schemaFile, "utf8"));
}

function main() {
  const threadRefSchema = resolveSharedSchema("thread-ref");
  assert(
    isThreadRef({ scope: "domain", key: "example.com" }),
    "thread ref contract should accept domain key"
  );
  if (threadRefSchema) {
    assert(
      Array.isArray(threadRefSchema.properties?.scope?.enum) &&
        threadRefSchema.properties.scope.enum.includes("video"),
      "external thread-ref schema should include video scope"
    );
  }
  assert(
    normalizeCorrelationId("  corr-abc-123  ") === "corr-abc-123",
    "correlation normalization should trim input"
  );
  assert(
    normalizeCorrelationId("x".repeat(200)).length === 128,
    "correlation normalization should cap length at 128"
  );
  // eslint-disable-next-line no-console
  console.log("contracts check passed");
}

main();
