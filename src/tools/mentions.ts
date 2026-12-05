import { z } from "zod";
import { ingestMessages } from "../cache.ts";
import { renderMessages } from "../discord/format.ts";
import { boundToSnowflake } from "../discord/snowflake.ts";
import type { Message } from "../discord/types.ts";
import { defineTool, untrustedName, type ToolDeps } from "./common.ts";

const inputSchema = z.object({
  guild: z.string().optional().describe("Only mentions in this server (name, ID or link)"),
  before: z.string().optional().describe("Message ID or date: older mentions"),
  limit: z.number().int().min(1).max(100).default(25),
  roles: z.boolean().default(true).describe("Include @role mentions"),
  everyone: z.boolean().default(true).describe("Include @everyone/@here"),
  detail: z.enum(["concise", "full"]).default("concise"),
});

type Args = z.output<typeof inputSchema>;

async function handler(a: Args, deps: ToolDeps, signal?: AbortSignal): Promise<string> {
  const guildId = a.guild ? await deps.lookup.guild(a.guild, signal) : undefined;
  const query: Record<string, string | number | boolean> = { limit: a.limit, roles: a.roles, everyone: a.everyone };
  if (guildId) query.guild_id = guildId;
  if (a.before) query.before = boundToSnowflake(a.before, deps.timeZone);
  const messages = await deps.client.request<Message[]>("GET", "/users/@me/mentions", { query, signal });
  ingestMessages(deps.store, messages);
  const name = guildId ? deps.store.guilds.get(guildId)?.name : undefined;
  const where = guildId ? ` in ${name ? untrustedName(name) : guildId}` : "";
  return renderMessages(
    messages,
    { entities: deps.store, timeZone: deps.timeZone, detail: a.detail },
    {
      header: `Mentions of you${where}, newest first (Discord keeps only the last 7 days)`,
      continuation: (n) => (n < messages.length || messages.length >= a.limit ? `before=${messages[n - 1]?.id}` : null),
    },
  ).text;
}

export const mentionsTool = defineTool({
  name: "discord_mentions",
  description:
    "Recent messages that mention you (@you, your roles, @everyone). Discord returns only the last 7 days. " +
    'Examples: {}; {guild:"My Server", roles:false, everyone:false}; {before:"1234567890123456789"}.',
  inputSchema,
  handler,
});
