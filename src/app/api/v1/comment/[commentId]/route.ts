import { NextRequest, NextResponse } from "next/server";

import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";

import { getCommentById } from "@/lib/protocol/service";



export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}



export async function GET(

  req: NextRequest,

  context: { params: Promise<{ commentId: string }> },

) {

  const origin = req.headers.get("origin");

  const { commentId } = await context.params;



  const comment = await getCommentById(commentId);

  if (!comment) {

    return withV1Cors(NextResponse.json({ error: "Not found" }, { status: 404 }), origin);

  }



  return withV1Cors(NextResponse.json(comment), origin);

}


