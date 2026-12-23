export class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

/**
 * Reads a request body as UTF-8 text while enforcing a strict byte ceiling BEFORE
 * buffering or JSON parsing (prevents memory exhaustion on large chunked payloads).
 */
export async function readRequestTextWithLimit(
  req: Request,
  maxBytes: number,
): Promise<string> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  if (req.body && typeof req.body.getReader === "function") {
    const reader = req.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PayloadTooLargeError(maxBytes);
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore lock release errors
      }
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  const text = await req.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }
  return text;
}
