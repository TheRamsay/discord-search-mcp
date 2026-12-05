import { MAX_SEARCH_OFFSET } from "./search-query.ts";
import { isSnowflake } from "./snowflake.ts";

/**
 * Opaque pagination state for discord_search.
 * Time sort pages by message ID bound, so new messages don't shift pages.
 * Relevance sort pages by offset (Discord caps it at 9975).
 */
export type SearchCursor =
  | { v: 1; sort: "time"; order: "desc" | "asc"; boundId: string }
  | { v: 1; sort: "relevance"; offset: number };

export function encodeCursor(c: SearchCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

const INVALID = "invalid cursor; pass the cursor exactly as printed by the previous discord_search call, or omit it";

export function decodeCursor(s: string): SearchCursor {
  let c: unknown;
  try {
    c = JSON.parse(Buffer.from(s.trim(), "base64url").toString("utf8"));
  } catch {
    throw new Error(INVALID);
  }
  if (typeof c !== "object" || c === null || (c as { v?: unknown }).v !== 1) throw new Error(INVALID);
  const o = c as Record<string, unknown>;
  if (o.sort === "time" && (o.order === "desc" || o.order === "asc") && typeof o.boundId === "string" && isSnowflake(o.boundId)) {
    return { v: 1, sort: "time", order: o.order, boundId: o.boundId };
  }
  if (o.sort === "relevance" && Number.isInteger(o.offset) && (o.offset as number) >= 0 && (o.offset as number) <= MAX_SEARCH_OFFSET) {
    return { v: 1, sort: "relevance", offset: o.offset as number };
  }
  throw new Error(INVALID);
}

/**
 * Cursor for the page after the messages actually shown.
 * `shownIds` are the hit IDs in display order (may be fewer than the page if output was truncated).
 * Returns null when there is nothing more to fetch. A short page is not treated as the end.
 */
export function nextSearchCursor(args: {
  sort: "time" | "relevance";
  order?: "desc" | "asc";
  previous?: SearchCursor;
  shownIds: string[];
  totalResults: number;
}): SearchCursor | null {
  const { shownIds } = args;
  if (shownIds.length === 0) return null;
  if (args.sort === "time") {
    const order = args.order ?? "desc";
    return { v: 1, sort: "time", order, boundId: shownIds[shownIds.length - 1]! };
  }
  const prev = args.previous?.sort === "relevance" ? args.previous.offset : 0;
  const offset = prev + shownIds.length;
  if (offset > MAX_SEARCH_OFFSET || offset >= args.totalResults) return null;
  return { v: 1, sort: "relevance", offset };
}
