import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, nextSearchCursor, type SearchCursor } from "../src/discord/cursor.ts";

describe("cursor encode/decode", () => {
  it.each<SearchCursor>([
    { v: 1, sort: "time", order: "desc", boundId: "1303688201851000038" },
    { v: 1, sort: "time", order: "asc", boundId: "1303688201851000038" },
    { v: 1, sort: "relevance", offset: 9975 },
  ])("round-trips %j", (c) => {
    const s = encodeCursor(c);
    expect(s).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(s)).toEqual(c);
  });

  it("rejects tampered or foreign cursors with an actionable message", () => {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    for (const bad of ["", "not base64!!", b64({ v: 2 }), b64({ v: 1, sort: "relevance", offset: 10000 }), b64({ v: 1, sort: "time", order: "desc", boundId: "abc" })]) {
      expect(() => decodeCursor(bad)).toThrow(/omit it/);
    }
  });
});

describe("nextSearchCursor", () => {
  it("time sort bounds on the last shown id", () => {
    expect(nextSearchCursor({ sort: "time", shownIds: ["30", "20", "10"], totalResults: 5000 })).toEqual({ v: 1, sort: "time", order: "desc", boundId: "10" });
    expect(nextSearchCursor({ sort: "time", order: "asc", shownIds: ["10", "20"], totalResults: 5 })).toEqual({ v: 1, sort: "time", order: "asc", boundId: "20" });
  });

  it("a short page is not the end; an empty page is", () => {
    expect(nextSearchCursor({ sort: "time", shownIds: ["1"], totalResults: 100 })).not.toBeNull();
    expect(nextSearchCursor({ sort: "time", shownIds: [], totalResults: 100 })).toBeNull();
  });

  it("relevance advances offset by shown count and stops at the cap or total", () => {
    expect(nextSearchCursor({ sort: "relevance", previous: { v: 1, sort: "relevance", offset: 25 }, shownIds: ["a", "b"], totalResults: 100 })).toEqual({ v: 1, sort: "relevance", offset: 27 });
    expect(nextSearchCursor({ sort: "relevance", shownIds: Array(25).fill("x"), totalResults: 25 })).toBeNull();
    expect(nextSearchCursor({ sort: "relevance", previous: { v: 1, sort: "relevance", offset: 9975 }, shownIds: Array(25).fill("x"), totalResults: 50000 })).toBeNull();
  });
});
