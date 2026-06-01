import { NextResponse } from "next/server";
import {
  cronAuthFailureResponse,
  cronNotConfiguredResponse,
  getCronSecrets,
  verifyCronBearer,
} from "@/lib/cron-auth";
import { processPendingCommits } from "@/lib/protocol/committer";

export async function GET(req: Request) {
  const secrets = getCronSecrets();

  if (secrets.length === 0) {
    if (process.env.NODE_ENV === "production") {
      return cronNotConfiguredResponse();
    }
  } else if (!verifyCronBearer(req.headers.get("authorization"))) {
    return cronAuthFailureResponse();
  }

  const processed = await processPendingCommits(100);
  return NextResponse.json({ processed });
}
