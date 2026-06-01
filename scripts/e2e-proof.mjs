#!/usr/bin/env node
/**
 * E2E proof smoke: recent comment → proof API → assert Merkle fields when committed.
 * Usage: node scripts/e2e-proof.mjs
 */
const CP = process.env.COMMENT_PROTOCOL_URL || "https://commentprotocol.com";

async function fetchJson(url) {
  const res = await fetch(url);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* raw */
  }
  return { ok: res.ok, status: res.status, json, text: text.slice(0, 300) };
}

async function main() {
  console.log(`E2E proof check against ${CP}\n`);

  const recent = await fetchJson(`${CP}/api/v1/apps/topnews/comments/recent?limit=20`);
  if (!recent.ok || !Array.isArray(recent.json?.comments)) {
    console.error("FAIL: could not fetch recent comments", recent.status);
    process.exit(1);
  }

  const comments = recent.json.comments;
  if (comments.length === 0) {
    console.log("SKIP: no comments yet — proof endpoint shape only");
    const fake = await fetchJson(`${CP}/api/v1/comment/nonexistent/proof`);
    if (fake.status !== 404) {
      console.error("FAIL: expected 404 for missing comment proof");
      process.exit(1);
    }
    console.log("PASS: proof endpoint returns 404 for missing comment");
    process.exit(0);
  }

  const committed = comments.find((c) => c.commitmentStatus === "committed" || c.verifiedOnChain);
  const target = committed ?? comments[0];
  const proof = await fetchJson(`${CP}/api/v1/comment/${target.id}/proof`);

  if (!proof.ok) {
    console.error("FAIL: proof endpoint HTTP", proof.status, proof.text);
    process.exit(1);
  }

  const p = proof.json;
  const hasShape =
    typeof p.commentId === "string" &&
    typeof p.cid === "string" &&
    typeof p.verified === "boolean" &&
    "merkleRoot" in p &&
    Array.isArray(p.merkleProof);

  if (!hasShape) {
    console.error("FAIL: proof response missing expected fields", p);
    process.exit(1);
  }

  console.log(`PASS: proof shape OK for comment ${p.commentId}`);
  console.log(`  commitmentStatus=${p.commitmentStatus} verified=${p.verified}`);

  if (p.commitmentStatus === "committed" || p.verified) {
    if (!p.merkleRoot) {
      console.error("FAIL: committed comment missing merkleRoot");
      process.exit(1);
    }
    console.log(`PASS: merkleRoot present (${String(p.merkleRoot).slice(0, 16)}…)`);
    if (p.merkleProof.length > 0) {
      console.log(`PASS: merkleProof has ${p.merkleProof.length} siblings`);
    } else {
      console.log("WARN: merkleProof empty (may be single-leaf batch or pending indexer sync)");
    }
    if (p.solanaTx) {
      console.log(`PASS: solanaTx=${p.solanaTx.slice(0, 20)}…`);
    }
  } else {
    console.log("INFO: comment not yet committed — proof endpoint reachable, batch pending");
  }

  process.exit(0);
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
