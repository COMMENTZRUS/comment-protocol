import { NextRequest, NextResponse } from "next/server";
import { buildSkyViewDssUrl } from "@/lib/skyview-url";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const SKYVIEW_TIMEOUT_MS = 18_000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

async function readBytesWithLimit(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declaredRaw = res.headers.get("content-length");
  if (declaredRaw) {
    const declared = Number(declaredRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
  }

  if (!res.body) {
    const fallback = new Uint8Array(await res.arrayBuffer());
    return fallback.byteLength <= maxBytes ? fallback : null;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`stars:cutout:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const raRaw = req.nextUrl.searchParams.get("ra");
  const decRaw = req.nextUrl.searchParams.get("dec");
  const pixelsRaw = req.nextUrl.searchParams.get("pixels");
  const sizeRaw = req.nextUrl.searchParams.get("size");

  const ra = raRaw != null ? Number(raRaw) : Number.NaN;
  const dec = decRaw != null ? Number(decRaw) : Number.NaN;
  if (
    !Number.isFinite(ra) ||
    !Number.isFinite(dec) ||
    ra < -360 ||
    ra > 360 ||
    dec < -90 ||
    dec > 90
  ) {
    return NextResponse.json(
      { error: "Valid numeric ra and dec are required" },
      { status: 400 }
    );
  }

  const pixelsParsed = pixelsRaw != null ? Number(pixelsRaw) : 500;
  const sizeParsed = sizeRaw != null ? Number(sizeRaw) : 0.35;
  const pixels = Number.isFinite(pixelsParsed)
    ? Math.min(800, Math.max(100, Math.round(pixelsParsed)))
    : 500;
  const sizeDeg = Number.isFinite(sizeParsed)
    ? Math.min(5, Math.max(0.05, sizeParsed))
    : 0.35;

  const upstreamUrl = buildSkyViewDssUrl(ra, dec, { pixels, sizeDeg });

  try {
    const res = await fetch(upstreamUrl, {
      headers: {
        "User-Agent": "CommentProtocol/1.0 (SkyView DSS2 cutout proxy)",
        Accept: "image/jpeg,image/*,*/*;q=0.8",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(SKYVIEW_TIMEOUT_MS),
    });

    if (!res.ok) {
      return NextResponse.json(
        { error: "SkyView cutout unavailable" },
        { status: 502 }
      );
    }

    const buf = await readBytesWithLimit(res, MAX_IMAGE_BYTES);
    if (!buf) {
      return NextResponse.json(
        { error: "SkyView cutout exceeded size limit" },
        { status: 502 }
      );
    }

    // Verify JPEG SOI marker (0xFF 0xD8) and minimum size.
    if (
      buf.byteLength < 4 ||
      buf[0] !== 0xff ||
      buf[1] !== 0xd8
    ) {
      return NextResponse.json(
        { error: "SkyView did not return a valid JPEG image" },
        { status: 502 }
      );
    }

    return new NextResponse(Buffer.from(buf), {
      status: 200,
      headers: {
        "Content-Type": "image/jpeg",
        "Cache-Control":
          "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800",
      },
    });
  } catch {
    return NextResponse.json(
      { error: "SkyView cutout temporarily unavailable" },
      { status: 502 }
    );
  }
}
