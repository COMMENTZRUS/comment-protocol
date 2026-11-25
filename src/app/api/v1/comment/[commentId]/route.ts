import { NextRequest, NextResponse } from "next/server";

import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";

import { getCommentById } from "@/lib/protocol/service";



export async function OPTIONS(req: NextRequest) {

  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(req.headers.get("origin")) });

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


