import { describe, expect, it } from "vitest";
import {
  categoryTagFromTargetId,
  resolveTopNewsBoardInfo,
} from "@/lib/protocol/category";

describe("TopNews board category & headline target resolution", () => {
  it("resolves main, denizen, and degen hub boards for both /item/ and /headline/ URLs", () => {
    expect(categoryTagFromTargetId("https://topnews.network/crypto/headline/abc123")).toBe("Crypto");
    expect(categoryTagFromTargetId("https://topnews.network/crypto/item/abc123")).toBe("Crypto");
    expect(categoryTagFromTargetId("https://topnews.network/podcasts/headline/pod1")).toBe("Podcasts");
    expect(categoryTagFromTargetId("https://topnews.network/awesome-news/headline/aw1")).toBe("awesome-news");
    expect(categoryTagFromTargetId("https://topnews.network/denizen/good-books/headline/b1")).toBe("good-books");
    expect(categoryTagFromTargetId("https://topnews.network/denizen/open-source-ai/item/b2")).toBe("open-source-ai");
    expect(categoryTagFromTargetId("https://topnews.network/degen/dark-ai/headline/d1")).toBe("dark-ai");
    expect(categoryTagFromTargetId("https://topnews.network/degen/degen/headline/d2")).toBe("degen");
  });

  it("prevents nested /degen/dark-ai from colliding with /ai or /degen", () => {
    const darkAi = resolveTopNewsBoardInfo("dark-ai");
    const ai = resolveTopNewsBoardInfo("ai");
    const degen = resolveTopNewsBoardInfo("degen");

    expect(darkAi).toEqual({ slug: "dark-ai", categoryTag: "dark-ai", pathPrefix: "/degen/dark-ai" });
    expect(ai).toEqual({ slug: "ai", categoryTag: "AI", pathPrefix: "/ai" });
    expect(degen).toEqual({ slug: "degen", categoryTag: "degen", pathPrefix: "/degen/degen" });

    expect(categoryTagFromTargetId("https://topnews.network/degen/dark-ai/headline/x")).toBe("dark-ai");
    expect(categoryTagFromTargetId("https://topnews.network/degen/dark-ai/headline/x")).not.toBe("AI");
    expect(categoryTagFromTargetId("https://topnews.network/degen/dark-ai/headline/x")).not.toBe("degen");
  });
});
