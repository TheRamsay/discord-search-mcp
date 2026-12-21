import { z } from "zod";
import { ingestChannels, ingestGuilds } from "../cache.ts";
import { channelLabel } from "../discord/format.ts";
import { ChannelType, type Channel } from "../discord/types.ts";
import { defineTool, joinWithinBudget, ToolError, untrustedName, type ToolDeps } from "./common.ts";

const inputSchema = z.object({
  kind: z.enum(["guilds", "channels", "dms", "threads"]),
  guild: z.string().optional().describe("kind=channels: server name, ID or link"),
  channel: z.string().optional().describe("kind=threads: parent channel or forum (ID, link, or \"#name\" with `guild`)"),
  query: z.string().optional().describe("Filter by name; required for kind=threads (Discord searches thread titles)"),
  archived: z.boolean().optional().describe("kind=threads: true = archived threads only"),
});

type Args = z.output<typeof inputSchema>;

const TYPE_LABELS: Record<number, string> = {
  [ChannelType.GuildVoice]: "voice",
  [ChannelType.GuildAnnouncement]: "announcement",
  [ChannelType.GuildStageVoice]: "stage",
  [ChannelType.GuildForum]: "forum",
  [ChannelType.GuildMedia]: "media",
  [ChannelType.AnnouncementThread]: "thread",
  [ChannelType.PublicThread]: "thread",
  [ChannelType.PrivateThread]: "private thread",
};

type Listed = Channel & { position?: number; last_message_id?: string | null };

const matches = (query: string | undefined, ...names: (string | null | undefined)[]) =>
  !query || names.some((n) => n?.toLowerCase().includes(query.trim().toLowerCase()));

async function listGuilds(a: Args, deps: ToolDeps, signal?: AbortSignal): Promise<string> {
  const guilds = await deps.client.request<{ id: string; name: string }[]>("GET", "/users/@me/guilds", { signal });
  ingestGuilds(deps.store, guilds);
  const lines = guilds
    .filter((g) => !deps.client.isGuildDenied(g.id) && matches(a.query, g.name))
    .map((g) => `${untrustedName(g.name)} = ${g.id}`);
  return joinWithinBudget(`Servers (${lines.length}):`, lines, "narrow with query");
}

/** Text-like channels grouped under their categories, in Discord's sidebar order. */
export function channelLines(channels: Listed[], query: string | undefined): string[] {
  const byPos = (x: Listed, y: Listed) => (x.position ?? 0) - (y.position ?? 0);
  const categories = channels.filter((c) => c.type === ChannelType.GuildCategory).sort(byPos);
  const line = (c: Listed) => {
    const type = TYPE_LABELS[c.type];
    return `#${c.name ?? c.id}${type ? ` (${type})` : ""} = ${c.id}`;
  };
  const children = (parent: string | null) =>
    channels
      .filter((c) => c.type !== ChannelType.GuildCategory && (c.parent_id ?? null) === parent && matches(query, c.name))
      .sort(byPos)
      .map((c) => `  ${line(c)}`);
  const out = children(null);
  for (const cat of categories) {
    const kids = children(cat.id);
    if (kids.length) out.push(`${cat.name ?? cat.id}:`, ...kids);
  }
  return out;
}

async function listChannels(a: Args, deps: ToolDeps, signal?: AbortSignal): Promise<string> {
  if (!a.guild) throw new ToolError("kind=channels needs `guild` (name, ID or link); see discord_list(kind=guilds)");
  const guildId = await deps.lookup.guild(a.guild, signal);
  const channels = (await deps.lookup.loadGuildChannels(guildId, signal)) as Listed[];
  const name = deps.store.guilds.get(guildId)?.name;
  const lines = channelLines(channels, a.query);
  return joinWithinBudget(`Channels in ${name ? untrustedName(name) : guildId}:`, lines, "narrow with query");
}

async function listDms(a: Args, deps: ToolDeps, signal?: AbortSignal): Promise<string> {
  const dms = (await deps.lookup.loadDms(signal)) as Listed[];
  const recent = (c: Listed) => BigInt(c.last_message_id ?? c.id);
  const lines = [...dms]
    .sort((x, y) => (recent(y) > recent(x) ? 1 : -1))
    .filter((c) => matches(a.query, c.name, ...(c.recipients ?? []).flatMap((u) => [u.username, u.global_name])))
    .map((c) => {
      const who = (c.recipients ?? []).map((u) => `@${u.username}`).join(", ");
      return `${c.name ? `group ${untrustedName(c.name)} (${who})` : channelLabel(c.id, deps.store)} = ${c.id}`;
    });
  return joinWithinBudget(`DMs, most recent first (${lines.length}):`, lines, "narrow with query");
}

async function listThreads(a: Args, deps: ToolDeps, signal?: AbortSignal): Promise<string> {
  if (!a.channel || !a.query) {
    throw new ToolError("kind=threads needs `channel` (the parent channel or forum) and `query` (words from the thread title)");
  }
  const guildId = a.guild ? await deps.lookup.guild(a.guild, signal) : undefined;
  const channelId = await deps.lookup.channel(a.channel, { ...(guildId ? { guildId } : {}), signal });
  const query: Record<string, string | boolean> = { name: a.query };
  if (a.archived !== undefined) query.archived = a.archived;
  const res = await deps.client.request<{ threads?: Listed[]; has_more?: boolean }>("GET", `/channels/${channelId}/threads/search`, {
    query,
    signal,
  });
  const threads = res.threads ?? [];
  ingestChannels(deps.store, threads, deps.store.channels.get(channelId)?.guildId ?? deps.store.channelGuilds.get(channelId) ?? guildId);
  const lines = threads.map((t) => `${untrustedName(t.name ?? t.id)} = ${t.id}`);
  const more = res.has_more ? " (more exist; refine query)" : "";
  return joinWithinBudget(`Threads in ${channelLabel(channelId, deps.store)} matching ${untrustedName(a.query)}${more}:`, lines, "refine query");
}

export const listTool = defineTool({
  name: "discord_list",
  description:
    "List servers, a server's channels, your DMs, or threads in a channel, with IDs to use in other tools. " +
    'Examples: {kind:"guilds"}; {kind:"channels", guild:"My Server"}; {kind:"dms", query:"alice"}; ' +
    '{kind:"threads", channel:"#help", guild:"My Server", query:"login bug"}.',
  inputSchema,
  async handler(a, deps, signal) {
    switch (a.kind) {
      case "guilds":
        return listGuilds(a, deps, signal);
      case "channels":
        return listChannels(a, deps, signal);
      case "dms":
        return listDms(a, deps, signal);
      case "threads":
        return listThreads(a, deps, signal);
    }
  },
});
