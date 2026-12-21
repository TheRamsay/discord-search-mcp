import { z } from "zod";
import { ingestMessages } from "../cache.ts";
import { channelLabel, renderMessages } from "../discord/format.ts";
import { parseDiscordLink } from "../discord/links.ts";
import { boundToSnowflake } from "../discord/snowflake.ts";
import type { Message } from "../discord/types.ts";
import { defineTool, ToolError, type ToolDeps } from "./common.ts";

export const MAX_READ_LIMIT = 100;

const inputSchema = z.object({
  target: z
    .string()
    .describe('Message link (reads around it), channel link, ‹g/c/m› ref, channel ID, "#name" (with `guild`), or "@user" for a DM'),
  guild: z.string().optional().describe("Server name/ID, only needed to resolve a channel name"),
  around: z.string().optional().describe("Message ID or date to center on"),
  before: z.string().optional().describe("Message ID or date: read older messages"),
  after: z.string().optional().describe("Message ID or date: read newer messages"),
  limit: z.number().int().min(1).max(MAX_READ_LIMIT).default(50),
  detail: z.enum(["concise", "full"]).default("concise").describe("full adds user IDs and attachment/embed URLs"),
});

type Args = z.output<typeof inputSchema>;

type Anchor = { kind: "latest" } | { kind: "around" | "before" | "after"; id: string };

async function handler(a: Args, deps: ToolDeps, signal?: AbortSignal): Promise<string> {
  const given = (["around", "before", "after"] as const).filter((k) => a[k]);
  if (given.length > 1) throw new ToolError("pass at most one of around, before, after");

  const link = parseDiscordLink(a.target);
  let channelId: string;
  let guildId: string | null | undefined;
  let anchor: Anchor;
  if (link?.kind === "message") {
    if (given.length) throw new ToolError("a message link already means around=<that message>; pass the channel instead to use before/after");
    channelId = link.channelId;
    const cachedG = deps.store.channels.get(channelId)?.guildId;
    guildId = link.guildId !== undefined ? link.guildId : cachedG !== undefined ? cachedG : deps.store.channelGuilds.get(channelId);
    anchor = { kind: "around", id: link.messageId };
  } else {
    const g = a.guild ? await deps.lookup.guild(a.guild, signal) : undefined;
    channelId = await deps.lookup.channel(a.target, { ...(g ? { guildId: g } : {}), signal });
    const linkG = link && link.kind !== "guild" ? link.guildId : undefined;
    const cachedG = deps.store.channels.get(channelId)?.guildId;
    guildId = linkG !== undefined ? linkG : cachedG !== undefined ? cachedG : (deps.store.channelGuilds.get(channelId) ?? g);
    const k = given[0];
    anchor = k ? { kind: k, id: boundToSnowflake(a[k]!, deps.timeZone) } : { kind: "latest" };
  }

  const query: Record<string, string | number> = { limit: a.limit };
  if (anchor.kind !== "latest") query[anchor.kind] = anchor.id;
  const page = await deps.client.request<Message[]>("GET", `/channels/${channelId}/messages`, {
    query,
    signal,
    ...(guildId !== undefined ? { guildId } : {}),
  });
  ingestMessages(deps.store, page);
  const messages = [...page].sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1));

  const where = anchor.kind === "latest" ? "latest" : `${anchor.kind} ${anchor.id}`;
  return renderMessages(
    messages,
    { entities: deps.store, timeZone: deps.timeZone, detail: a.detail, ...(guildId !== undefined ? { guildId } : {}) },
    {
      header: `Messages in ${channelLabel(channelId, deps.store)} (${where}), oldest first`,
      continuation: (n) => continuation(messages, n, anchor.kind, a.limit),
    },
  ).text;
}

/** Hint for the next read, given messages in ascending order of which `n` were shown. */
export function continuation(messages: Message[], n: number, kind: Anchor["kind"], limit: number): string | null {
  if (messages.length === 0) return null;
  // Budget cut: continue forward from the last message shown.
  if (n < messages.length) return `after=${messages[n - 1]!.id}`;
  const first = messages[0]!.id;
  const last = messages[messages.length - 1]!.id;
  const full = messages.length >= limit;
  if (kind === "after") return full ? `after=${last}` : null;
  if (kind === "around") return `before=${first} (older) or after=${last} (newer)`;
  return full ? `before=${first}` : null;
}

export const readTool = defineTool({
  name: "discord_read",
  description:
    "Read a channel's or DM's message history. A message link reads the messages around it. " +
    'Examples: {target:"https://discord.com/channels/1…/2…/3…"}; {target:"‹1…/2…/3…›"}; ' +
    '{target:"#general", guild:"My Server", before:"2026-03-01"}; {target:"@alice", limit:20}. ' +
    "Up to 100 messages, printed oldest first; the last line says how to continue.",
  inputSchema,
  handler,
});
