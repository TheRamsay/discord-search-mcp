import { z } from "zod";
import { ingestSearch } from "../cache.ts";
import { DiscordError } from "../client.ts";
import { decodeCursor, encodeCursor, nextSearchCursor, type SearchCursor } from "../discord/cursor.ts";
import { channelLabel, formatTotal, renderMessages, searchHits } from "../discord/format.ts";
import { parseDiscordLink } from "../discord/links.ts";
import {
  buildSearchParams,
  buildTabsSearchBody,
  MAX_SEARCH_LIMIT,
  type AuthorType,
  type HasType,
  type SearchFilters,
  type SearchRequest,
} from "../discord/search-query.ts";
import { boundToSnowflake, isSnowflake } from "../discord/snowflake.ts";
import type { SearchResponse } from "../discord/types.ts";
import { defineTool, ToolError, untrustedName, type ToolDeps } from "./common.ts";

const AUTHOR_TYPES: AuthorType[] = ["user", "bot", "webhook"];
const HAS_TYPES: HasType[] = ["image", "sound", "video", "file", "sticker", "embed", "link", "poll", "snapshot"];
const negatable = <T extends string>(xs: T[]) => [...xs, ...xs.map((x) => `-${x}` as `-${T}`)] as [T | `-${T}`, ...(T | `-${T}`)[]];

const ids = (what: string) => z.array(z.string()).max(10).optional().describe(what);

const inputSchema = z.object({
  scope: z
    .enum(["guild", "channel", "dms"])
    .describe("guild = one server (optionally narrowed with `channels`); channel = one channel, thread or DM; dms = all DMs, or one DM via `channel`"),
  guild: z
    .string()
    .optional()
    .describe('Server for scope=guild, or for scope=channel with a channel name or uncached bare ID: name, ID, or link, e.g. "My Server", "123…", "https://discord.com/channels/123…"'),
  channel: z
    .string()
    .optional()
    .describe(
      'Channel for scope=channel, or one DM for scope=dms: "#general", "@alice", ID, link, or ‹g/c/m› ref. ' +
        "A bare ID of a server channel that hasn't been seen yet needs `guild` too (a link carries it)",
    ),
  channels: ids("scope=guild only: restrict to several channels (names need `guild`, or use IDs/links); for one channel scope=channel works too"),
  content: z.string().optional().describe("Words to search for"),
  author: ids('Authors: username, "@alice", or user ID'),
  author_type: z.array(z.enum(negatable(AUTHOR_TYPES))).optional().describe('e.g. ["bot"] or ["-bot"] to exclude bots'),
  mentions: ids("Messages mentioning these users"),
  has: z.array(z.enum(negatable(HAS_TYPES))).optional().describe('e.g. ["link"], ["image","-embed"]'),
  after: z.string().optional().describe('After this date or message ID: "2026-03-01", "2026-03-01 14:00", ISO timestamp, or snowflake'),
  before: z.string().optional().describe("Before this date or message ID"),
  pinned: z.boolean().optional(),
  replied_to: ids("Replies to messages by these users"),
  sort: z.enum(["time", "relevance"]).default("time").describe("time = newest first"),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).default(MAX_SEARCH_LIMIT),
  cursor: z.string().optional().describe("From a previous result's `cursor=…`; pass it with the same other arguments"),
  detail: z.enum(["concise", "full"]).default("concise").describe("full adds user IDs and attachment/embed URLs"),
});

type Args = z.output<typeof inputSchema>;

export const DMS_TABS_UNVERIFIED =
  "searching all DMs at once is not verified against Discord yet; search one DM instead (scope=dms, channel=@user or a DM channel ID; see discord_list(kind=dms))";

/**
 * The search target. A server channel (or thread) is searched through the guild route with
 * channel_id; Discord accepts /channels/{id}/messages/search only for DMs and group DMs.
 */
type Target =
  | { kind: "guild"; guildId: string; label: string }
  | { kind: "channel"; channelId: string; guildId: string | null; label: string }
  | { kind: "dms"; label: string };

/** Guild named by a link or ‹g/c/m› ref: an ID, null for `@me`, undefined for no link or a `?` ref. */
function linkGuild(input: string): string | null | undefined {
  const link = parseDiscordLink(input);
  return link && link.kind !== "guild" ? link.guildId : undefined;
}

/** Guild of a channel (null = DM), from the cache, the link, or `guild`; loads the DM list once if none of them knows. */
async function channelGuild(input: string, channelId: string, guildArg: string | undefined, deps: ToolDeps, signal?: AbortSignal) {
  const known = () => {
    const ch = deps.store.channels.get(channelId);
    if (ch && ch.guildId !== undefined) return ch.guildId;
    return deps.store.channelGuilds.get(channelId);
  };
  const fromCache = known();
  const fromLink = linkGuild(input);
  // `??` would skip null (a DM), so take the first source that knows.
  const resolved = fromCache !== undefined ? fromCache : fromLink !== undefined ? fromLink : guildArg;
  if (resolved !== undefined) {
    if (guildArg && resolved !== guildArg) {
      throw new ToolError(
        resolved === null
          ? `channel ${channelId} is a DM, not in server ${guildArg}; omit \`guild\``
          : `channel ${channelId} belongs to server ${resolved}, not ${guildArg}`,
      );
    }
    return resolved;
  }
  await deps.lookup.loadDms(signal);
  const afterDms = known();
  if (afterDms !== undefined) return afterDms;
  throw new ToolError(
    `channel ${channelId} isn't a DM and its server isn't known yet; pass \`guild\` (name, ID or link) ` +
      "or the full link https://discord.com/channels/<server>/<channel>",
  );
}

function isDirectRef(s: string): boolean {
  const t = s.trim();
  return isSnowflake(t) || /^<#\d+>$/.test(t) || parseDiscordLink(t) !== null;
}

async function resolveTarget(a: Args, deps: ToolDeps, signal?: AbortSignal): Promise<Target> {
  const { lookup, store } = deps;
  if (a.scope === "guild") {
    if (!a.guild) throw new ToolError("scope=guild needs `guild` (name, ID or link); see discord_list(kind=guilds)");
    const guildId = await lookup.guild(a.guild, signal);
    const name = store.guilds.get(guildId)?.name;
    return { kind: "guild", guildId, label: name ? `server ${untrustedName(name)}` : `server ${guildId}` };
  }
  if (a.channels?.length) throw new ToolError("`channels` only works with scope=guild; for one channel use scope=channel with `channel`");
  if (a.scope === "channel") {
    if (!a.channel) throw new ToolError('scope=channel needs `channel` (e.g. "#general" with `guild`, an ID, or a link)');
    const guildArg = a.guild ? await lookup.guild(a.guild, signal) : undefined;
    const channelId = await lookup.channel(a.channel, { ...(guildArg ? { guildId: guildArg } : {}), signal });
    const guildId = await channelGuild(a.channel, channelId, guildArg, deps, signal);
    return { kind: "channel", channelId, guildId, label: channelLabel(channelId, store) };
  }
  if (!a.channel) return { kind: "dms", label: "all DMs" };
  // In DM scope a bare name means a DM partner or group name.
  const input = isDirectRef(a.channel) || /^[@#]/.test(a.channel.trim()) ? a.channel : `@${a.channel.trim()}`;
  const channelId = await lookup.channel(input, { signal });
  const knownGuild = store.channels.get(channelId)?.guildId ?? store.channelGuilds.get(channelId) ?? linkGuild(a.channel);
  if (knownGuild) {
    throw new ToolError(`channel ${channelId} belongs to server ${knownGuild}, not a DM; use scope="channel" instead`);
  }
  return { kind: "channel", channelId, guildId: null, label: channelLabel(channelId, store) };
}

async function resolveFilters(a: Args, deps: ToolDeps, guildId: string | undefined, signal?: AbortSignal): Promise<SearchFilters> {
  const users = async (xs: string[] | undefined) => {
    const out: string[] = [];
    for (const x of xs ?? []) out.push(await deps.lookup.user(x, signal));
    return out.length ? out : undefined;
  };
  const channelIds: string[] = [];
  for (const c of a.channels ?? []) channelIds.push(await deps.lookup.channel(c, { ...(guildId ? { guildId } : {}), signal }));
  const f: SearchFilters = {};
  if (a.content) f.content = a.content;
  const authorIds = await users(a.author);
  if (authorIds) f.authorIds = authorIds;
  if (a.author_type?.length) f.authorTypes = a.author_type;
  const mentionIds = await users(a.mentions);
  if (mentionIds) f.mentionIds = mentionIds;
  if (a.has?.length) f.has = a.has;
  if (channelIds.length) f.channelIds = channelIds;
  if (a.after) f.minId = boundToSnowflake(a.after, deps.timeZone);
  if (a.before) f.maxId = boundToSnowflake(a.before, deps.timeZone);
  if (a.pinned !== undefined) f.pinned = a.pinned;
  const replied = await users(a.replied_to);
  if (replied) f.repliedToUserIds = replied;
  return f;
}

async function fetchSearch(target: Target, req: SearchRequest, deps: ToolDeps, signal?: AbortSignal): Promise<SearchResponse> {
  const { client } = deps;
  if (target.kind === "guild") {
    return client.request<SearchResponse>("GET", `/guilds/${target.guildId}/messages/search`, { query: buildSearchParams(req), signal });
  }
  if (target.kind === "channel" && target.guildId !== null) {
    const scoped: SearchRequest = { ...req, filters: { ...req.filters, channelIds: [target.channelId] } };
    return client.request<SearchResponse>("GET", `/guilds/${target.guildId}/messages/search`, { query: buildSearchParams(scoped), signal });
  }
  if (target.kind === "channel") {
    return client.request<SearchResponse>("GET", `/channels/${target.channelId}/messages/search`, {
      query: buildSearchParams(req),
      signal,
      guildId: null,
    });
  }
  let res: { tabs?: { messages?: SearchResponse } };
  try {
    res = await client.request("POST", "/users/@me/messages/search/tabs", { body: buildTabsSearchBody(req), signal, guildId: null });
  } catch (err) {
    if (err instanceof DiscordError && err.code === "http") throw new ToolError(`${DMS_TABS_UNVERIFIED} (Discord said: ${err.message})`);
    throw err;
  }
  const tab = res.tabs?.messages;
  if (!tab || !Array.isArray(tab.messages)) throw new ToolError(`${DMS_TABS_UNVERIFIED} (unexpected response shape)`);
  return tab;
}

async function handler(a: Args, deps: ToolDeps, signal?: AbortSignal): Promise<string> {
  const cursor: SearchCursor | undefined = a.cursor ? decodeCursor(a.cursor) : undefined;
  const target = await resolveTarget(a, deps, signal);
  const guildId = target.kind === "guild" ? target.guildId : target.kind === "channel" ? (target.guildId ?? undefined) : undefined;
  const filters = await resolveFilters(a, deps, guildId, signal);
  const req: SearchRequest = { filters, sort: a.sort, limit: a.limit, ...(cursor ? { cursor } : {}) };

  const res = await fetchSearch(target, req, deps, signal);
  ingestSearch(deps.store, res, guildId);
  const hits = searchHits(res);
  const rendered = renderMessages(
    hits,
    {
      entities: deps.store,
      timeZone: deps.timeZone,
      detail: a.detail,
      guildId: target.kind === "dms" ? null : target.guildId,
    },
    {
      header: `Search in ${target.label}, sort=${a.sort}: ${formatTotal(res.total_results)} results`,
      continuation: (n) => {
        const next = nextSearchCursor({
          sort: a.sort,
          ...(cursor ? { previous: cursor } : {}),
          shownIds: hits.slice(0, n).map((m) => m.id),
          totalResults: res.total_results,
        });
        return next ? `cursor=${encodeCursor(next)}` : null;
      },
    },
  );
  return rendered.text;
}

export const searchTool = defineTool({
  name: "discord_search",
  description:
    "Search messages with Discord's server-side search, in one server, one channel/DM, or your DMs. " +
    "Names, IDs, discord.com links and ‹guild/channel/message› refs are accepted wherever a server, channel or user is expected. " +
    'Examples: {scope:"guild", guild:"My Server", content:"deploy", author:["alice"]}; ' +
    '{scope:"channel", channel:"https://discord.com/channels/1…/2…", has:["link"], after:"2026-03-01"}; ' +
    '{scope:"dms", channel:"@bob", content:"invoice"}. ' +
    "Totals are approximate; a short page does not mean the end. To get the next page, repeat the call with the printed cursor.",
  inputSchema,
  handler,
});
