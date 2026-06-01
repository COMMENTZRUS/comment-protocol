import { NextResponse } from "next/server";
import { processPendingCommits } from "@/lib/protocol/committer";

function getAcceptedCronSecrets(): string[] {
  const raw = [process.env.CRON_SECRET, process.env.COMMITTER_CRON_SECRET];
  return raw.map((s) => s?.trim()).filter((s): s is string => Boolean(s));
}

export async function GET(req: Request) {
  const secrets = getAcceptedCronSecrets();
  const authHeader = req.headers.get("authorization");
  const token = authHeader?.replace(/^Bearer\s+/i, "").trim();

  if (secrets.length === 0) {
    if (process.env.NODE_ENV === "production") {
      return NextResponse.json({ error: "Cron secret not configured" }, { status: 503 });
    }
  } else if (!token || !secrets.includes(token)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const processed = await processPendingCommits(25);
  return NextResponse.json({ processed });
}
