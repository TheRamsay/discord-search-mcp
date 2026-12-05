import type { SearchCursor } from "./cursor.ts";

export type AuthorType = "user" | "bot" | "webhook";
export type HasType = "image" | "sound" | "video" | "file" | "sticker" | "embed" | "link" | "poll" | "snapshot";
/** A leading `-` negates the filter, as in the web client. */
export type Negatable<T extends string> = T | `-${T}`;

export const MAX_SEARCH_LIMIT = 25;
export const MAX_SEARCH_OFFSET = 9975;

/** Search filters with every name already resolved to an ID and every date to a snowflake. */
export interface SearchFilters {
  content?: string;
  authorIds?: string[];
  authorTypes?: Negatable<AuthorType>[];
  mentionIds?: string[];
  has?: Negatable<HasType>[];
  /** Ignored by Discord for DMs; callers should not pass it for DM scope. */
  channelIds?: string[];
  /** Exclusive lower bound (`after`). */
  minId?: string;
  /** Exclusive upper bound (`before`). */
  maxId?: string;
  pinned?: boolean;
  repliedToUserIds?: string[];
}

export type SearchSort = "time" | "relevance";

export interface SearchRequest {
  filters: SearchFilters;
  sort: SearchSort;
  /** Only meaningful for time sort. Default desc. */
  order?: "desc" | "asc";
  /** 1..25, default 25. */
  limit?: number;
  cursor?: SearchCursor;
}

interface Normalized {
  filters: SearchFilters;
  sortBy: "timestamp" | "relevance";
  sortOrder: "desc" | "asc";
  offset: number;
  limit: number;
}

function normalize(req: SearchRequest): Normalized {
  const order = req.order ?? "desc";
  const limit = req.limit ?? MAX_SEARCH_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    throw new RangeError(`limit must be 1..${MAX_SEARCH_LIMIT}`);
  }
  const filters = { ...req.filters };
  let offset = 0;
  const c = req.cursor;
  if (c) {
    if (c.sort !== req.sort) throw new Error("cursor belongs to a search with a different sort; start over without cursor");
    if (c.sort === "relevance") offset = c.offset;
    // A time cursor replaces the matching bound; the user's bound is always looser.
    else if (c.order === "desc") filters.maxId = c.boundId;
    else filters.minId = c.boundId;
  }
  return {
    filters,
    sortBy: req.sort === "time" ? "timestamp" : "relevance",
    sortOrder: order,
    offset,
    limit,
  };
}

/**
 * Query string for GET /guilds/{id}/messages/search and /channels/{id}/messages/search.
 * Parameter order and the always-present offset/include_nsfw follow the observed web client.
 */
export function buildSearchParams(req: SearchRequest): URLSearchParams {
  const n = normalize(req);
  const f = n.filters;
  const p = new URLSearchParams();
  if (f.content) p.append("content", f.content);
  for (const id of f.authorIds ?? []) p.append("author_id", id);
  for (const t of f.authorTypes ?? []) p.append("author_type", t);
  for (const id of f.mentionIds ?? []) p.append("mentions", id);
  for (const h of f.has ?? []) p.append("has", h);
  for (const id of f.channelIds ?? []) p.append("channel_id", id);
  if (f.minId) p.append("min_id", f.minId);
  if (f.maxId) p.append("max_id", f.maxId);
  if (f.pinned !== undefined) p.append("pinned", String(f.pinned));
  for (const id of f.repliedToUserIds ?? []) p.append("replied_to_user_id", id);
  // The web client omits limit (server default 25); only send it when smaller.
  if (n.limit !== MAX_SEARCH_LIMIT) p.append("limit", String(n.limit));
  p.append("sort_by", n.sortBy);
  p.append("sort_order", n.sortOrder);
  p.append("offset", String(n.offset));
  p.append("include_nsfw", "true");
  return p;
}

/**
 * JSON body for POST /users/@me/messages/search/tabs with a single `messages` tab.
 * UNVERIFIED: shape taken from docs.discord.food, not yet seen in a captured request.
 * Pagination uses max_id/min_id or offset (same as GET), not the tab `cursor` object.
 */
export function buildTabsSearchBody(req: SearchRequest): Record<string, unknown> {
  const n = normalize(req);
  const f = n.filters;
  const tab: Record<string, unknown> = {
    sort_by: n.sortBy,
    sort_order: n.sortOrder,
    offset: n.offset,
    limit: n.limit,
  };
  if (f.content) tab.content = f.content;
  if (f.authorIds?.length) tab.author_id = f.authorIds;
  if (f.authorTypes?.length) tab.author_type = f.authorTypes;
  if (f.mentionIds?.length) tab.mentions = f.mentionIds;
  if (f.has?.length) tab.has = f.has;
  if (f.minId) tab.min_id = f.minId;
  if (f.maxId) tab.max_id = f.maxId;
  if (f.pinned !== undefined) tab.pinned = f.pinned;
  if (f.repliedToUserIds?.length) tab.replied_to_user_id = f.repliedToUserIds;
  return { tabs: { messages: tab }, include_nsfw: true };
}
