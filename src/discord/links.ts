export type DiscordLink =
  | { kind: "guild"; guildId: string }
  /** guildId is null for DMs (`@me`) and undefined for short refs with an unknown guild (`?`). */
  | { kind: "channel"; guildId: string | null | undefined; channelId: string }
  | { kind: "message"; guildId: string | null | undefined; channelId: string; messageId: string };

const URL_LINK =
  /^<?https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(@me|\d{17,20})(?:\/(\d{17,20})(?:\/(\d{17,20}))?)?\/?(?:[?#]\S*)?>?$/;
// Short ref as printed by format.ts: ‹guild/channel/message›, guild may be `@me` or `?`.
const SHORT_REF = /^‹?(@me|\?|\d{17,20})\/(\d{17,20})(?:\/(\d{17,20}))?›?$/;

/** Parse a discord.com / ptb / canary channel or message link, or a ‹g/c/m› ref from our own output. */
export function parseDiscordLink(input: string): DiscordLink | null {
  const s = input.trim();
  const m = URL_LINK.exec(s) ?? SHORT_REF.exec(s);
  if (!m) return null;
  const [, g, c, msg] = m;
  const guildId = g === "@me" ? null : g === "?" ? undefined : g!;
  if (!c) return guildId ? { kind: "guild", guildId } : null;
  if (!msg) return { kind: "channel", guildId, channelId: c };
  return { kind: "message", guildId, channelId: c, messageId: msg };
}

/** The compact reference format.ts prints after each message. */
export function shortRef(guildId: string | null | undefined, channelId: string, messageId: string): string {
  const g = guildId === undefined ? "?" : guildId === null ? "@me" : guildId;
  return `‹${g}/${channelId}/${messageId}›`;
}
