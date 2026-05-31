import { NextResponse } from "next/server";
import { processPendingCommits } from "@/lib/protocol/committer";

export async function GET(req: Request) {
  const secret = process.env.COMMITTER_CRON_SECRET?.trim();
  const auth = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
  if (secret && auth !== secret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const processed = await processPendingCommits(25);
  return NextResponse.json({ processed });
}
