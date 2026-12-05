import { describe, expect, it } from "vitest";
import { buildSearchParams, buildTabsSearchBody } from "../src/discord/search-query.ts";

describe("buildSearchParams", () => {
  it("matches the query observed in the web client", () => {
    const p = buildSearchParams({ filters: { authorIds: ["608530431031000054"] }, sort: "time" });
    expect(p.toString()).toBe("author_id=608530431031000054&sort_by=timestamp&sort_order=desc&offset=0&include_nsfw=true");
  });

  it("repeats array filters and supports negation", () => {
    const p = buildSearchParams({
      filters: {
        content: "deploy failed",
        authorIds: ["1", "2"],
        authorTypes: ["-bot", "user"],
        mentionIds: ["3"],
        has: ["image", "-link"],
        channelIds: ["4", "5"],
        minId: "100",
        maxId: "200",
        pinned: false,
        repliedToUserIds: ["6"],
      },
      sort: "relevance",
      limit: 10,
    });
    expect(p.getAll("author_id")).toEqual(["1", "2"]);
    expect(p.getAll("author_type")).toEqual(["-bot", "user"]);
    expect(p.getAll("has")).toEqual(["image", "-link"]);
    expect(p.getAll("channel_id")).toEqual(["4", "5"]);
    expect(p.get("content")).toBe("deploy failed");
    expect(p.get("mentions")).toBe("3");
    expect(p.get("min_id")).toBe("100");
    expect(p.get("max_id")).toBe("200");
    expect(p.get("pinned")).toBe("false");
    expect(p.get("replied_to_user_id")).toBe("6");
    expect(p.get("limit")).toBe("10");
    expect(p.get("sort_by")).toBe("relevance");
    expect(p.get("offset")).toBe("0");
    expect(p.get("include_nsfw")).toBe("true");
    expect(p.has("track_exact_total_hits")).toBe(false);
  });

  it("time cursor replaces max_id (desc) or min_id (asc)", () => {
    const desc = buildSearchParams({
      filters: { maxId: "999" },
      sort: "time",
      cursor: { v: 1, sort: "time", order: "desc", boundId: "500" },
    });
    expect(desc.get("max_id")).toBe("500");
    expect(desc.get("offset")).toBe("0");
    const asc = buildSearchParams({
      filters: { minId: "1" },
      sort: "time",
      order: "asc",
      cursor: { v: 1, sort: "time", order: "asc", boundId: "500" },
    });
    expect(asc.get("min_id")).toBe("500");
    expect(asc.get("sort_order")).toBe("asc");
  });

  it("relevance cursor sets offset", () => {
    const p = buildSearchParams({ filters: {}, sort: "relevance", cursor: { v: 1, sort: "relevance", offset: 50 } });
    expect(p.get("offset")).toBe("50");
  });

  it("rejects a cursor from another sort and bad limits", () => {
    expect(() => buildSearchParams({ filters: {}, sort: "time", cursor: { v: 1, sort: "relevance", offset: 25 } })).toThrow(/different sort/);
    expect(() => buildSearchParams({ filters: {}, sort: "time", limit: 26 })).toThrow(/limit/);
    expect(() => buildSearchParams({ filters: {}, sort: "time", limit: 0 })).toThrow(/limit/);
  });
});

describe("buildTabsSearchBody (unverified shape)", () => {
  it("builds a single messages tab without track_exact_total_hits", () => {
    const body = buildTabsSearchBody({
      filters: { content: "hi", authorIds: ["1"], has: ["file"] },
      sort: "time",
      cursor: { v: 1, sort: "time", order: "desc", boundId: "777" },
    });
    expect(body).toEqual({
      tabs: {
        messages: {
          sort_by: "timestamp",
          sort_order: "desc",
          offset: 0,
          limit: 25,
          content: "hi",
          author_id: ["1"],
          has: ["file"],
          max_id: "777",
        },
      },
      include_nsfw: true,
    });
    expect(JSON.stringify(body)).not.toContain("track_exact_total_hits");
  });
});
