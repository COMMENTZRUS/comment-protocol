import { NextRequest, NextResponse } from "next/server";
import { buildAladinHipsUrl, buildSkyViewDssUrl } from "@/lib/skyview-url";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

type UpstreamCandidate = {
  source: string;
  url: string;
  timeoutMs: number;
};

async function fetchValidJpeg(
  candidate: UpstreamCandidate
): Promise<Uint8Array | null> {
  try {
    const res = await fetch(candidate.url, {
      headers: {
        "User-Agent": "CommentProtocol/1.0 (DSS2 sky cutout proxy)",
        Accept: "image/jpeg,image/*,*/*;q=0.8",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(candidate.timeoutMs),
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }

    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
      await res.body?.cancel().catch(() => {});
      return null;
    }

    // L-V4-08: Stream-read response body chunk-by-chunk enforcing MAX_IMAGE_BYTES
    // (and JPEG SOI magic header early) before buffering into memory.
    let buf: Uint8Array;
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      let headerByte0: number | null = null;
      let headerByte1: number | null = null;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          if (headerByte0 === null) {
            headerByte0 = value[0];
            if (value.byteLength >= 2) {
              headerByte1 = value[1];
            }
          } else if (headerByte1 === null) {
            headerByte1 = value[0];
          }
          if (
            headerByte0 !== null &&
            headerByte1 !== null &&
            (headerByte0 !== 0xff || headerByte1 !== 0xd8)
          ) {
            await reader.cancel().catch(() => {});
            return null;
          }

          totalBytes += value.byteLength;
          if (totalBytes > MAX_IMAGE_BYTES) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(value);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
      if (totalBytes < 1024 || totalBytes > MAX_IMAGE_BYTES) {
        return null;
      }
      buf = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        buf.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      buf = new Uint8Array(await res.arrayBuffer());
    }

    // Verify JPEG SOI marker (0xFF 0xD8) and reasonable payload size.
    if (
      buf.byteLength < 1024 ||
      buf.byteLength > MAX_IMAGE_BYTES ||
      buf[0] !== 0xff ||
      buf[1] !== 0xd8
    ) {
      return null;
    }

    return buf;
  } catch {
    return null;
  }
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

  const raTrim = raRaw?.trim() ?? "";
  const decTrim = decRaw?.trim() ?? "";
  const ra = raTrim ? Number(raTrim) : Number.NaN;
  const dec = decTrim ? Number(decTrim) : Number.NaN;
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

  const pixelsTrim = pixelsRaw?.trim() ?? "";
  const sizeTrim = sizeRaw?.trim() ?? "";
  const pixelsParsed = pixelsTrim ? Number(pixelsTrim) : 500;
  const sizeParsed = sizeTrim ? Number(sizeTrim) : 0.5;
  const pixels = Number.isFinite(pixelsParsed)
    ? Math.min(800, Math.max(100, Math.round(pixelsParsed)))
    : 500;
  const sizeDeg = Number.isFinite(sizeParsed)
    ? Math.min(30, Math.max(0.05, sizeParsed))
    : 0.5;

  const candidates: UpstreamCandidate[] = [
    {
      source: "cds-dss2-color",
      url: buildAladinHipsUrl(ra, dec, { pixels, sizeDeg, survey: "color" }),
      timeoutMs: 10_000,
    },
    {
      source: "cds-dss2-red",
      url: buildAladinHipsUrl(ra, dec, { pixels, sizeDeg, survey: "red" }),
      timeoutMs: 8_000,
    },
    {
      source: "nasa-skyview-dss2-red",
      url: buildSkyViewDssUrl(ra, dec, { pixels, sizeDeg }),
      timeoutMs: 12_000,
    },
  ];

  for (const candidate of candidates) {
    const buf = await fetchValidJpeg(candidate);
    if (buf) {
      return new NextResponse(Buffer.from(buf), {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "X-Cutout-Source": candidate.source,
          "Cache-Control":
            "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800",
        },
      });
    }
  }

  return NextResponse.json(
    { error: "Sky cutout temporarily unavailable" },
    { status: 502 }
  );
}
