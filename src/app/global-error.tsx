"use client";

import Link from "next/link";
import { useEffect } from "react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[Comment Protocol] Global error boundary caught:", error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "24px",
          background: "#f6f6ef",
          color: "#18181b",
          fontFamily:
            "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        }}
      >
        <main
          style={{
            width: "100%",
            maxWidth: 480,
            border: "2px solid #18181b",
            borderRadius: 6,
            background: "#ffffff",
            padding: 24,
            textAlign: "center",
            boxShadow: "4px 4px 0 #18181b",
          }}
        >
          <p
            style={{
              margin: 0,
              fontSize: 11,
              fontWeight: 900,
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              color: "#71717a",
            }}
          >
            Comment Protocol
          </p>
          <h1 style={{ margin: "8px 0 0", fontSize: 20, fontWeight: 900 }}>
            Service temporarily unavailable
          </h1>
          <p style={{ margin: "10px 0 0", fontSize: 14, color: "#3f3f46" }}>
            We hit an unexpected issue while rendering this page. Please retry
            in a few seconds.
          </p>
          {error?.digest ? (
            <p
              style={{
                margin: "10px 0 0",
                fontSize: 11,
                fontFamily: "monospace",
                color: "#71717a",
              }}
            >
              Reference: {error.digest}
            </p>
          ) : null}
          <div
            style={{
              marginTop: 20,
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "center",
              gap: 10,
            }}
          >
            <button
              type="button"
              onClick={() => reset()}
              style={{
                cursor: "pointer",
                border: "2px solid #18181b",
                background: "#18181b",
                color: "#ffffff",
                padding: "8px 16px",
                fontSize: 12,
                fontWeight: 800,
                boxShadow: "2px 2px 0 #18181b",
              }}
            >
              Retry
            </button>
            <Link
              href="/"
              style={{
                border: "2px solid #18181b",
                background: "#ffffff",
                color: "#18181b",
                padding: "8px 16px",
                fontSize: 12,
                fontWeight: 700,
                textDecoration: "none",
                boxShadow: "2px 2px 0 #18181b",
              }}
            >
              Go Home
            </Link>
          </div>
        </main>
      </body>
    </html>
  );
}
