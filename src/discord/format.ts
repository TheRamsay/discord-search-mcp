import { shortRef } from "./links.ts";
import { ChannelType, type Attachment, type Embed, type Entities, type Message, type SearchResponse, type User } from "./types.ts";

export type Detail = "concise" | "full";

export interface FormatContext {
  entities: Entities;
  /** IANA zone used for every timestamp in the output. */
  timeZone: string;
  detail: Detail;
  /** Guild the request was scoped to; used when neither the message nor the channel cache knows it. */
  guildId?: string | null;
}

export const DEFAULT_BUDGET_TOKENS = 7000;
const CHARS_PER_TOKEN = 4;

// Untrusted text (message content, embed text, names) is wrapped in «…».
// Inside it, `\`, `«` and `»` are backslash-escaped so content can't close the
// delimiter or forge a ‹g/c/m› ref; names and filenames have the delimiters stripped.
export const OPEN = "«";
export const CLOSE = "»";

export function escapeUntrusted(text: string): string {
  return text.replace(/[\\«»‹›]/g, (c) => `\\${c}`);
}

function quote(text: string): string {
  return `${OPEN}${escapeUntrusted(text)}${CLOSE}`;
}

/** Names, filenames: single line, no delimiter characters. */
function cleanName(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/[«»‹›]/g, "");
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

// Message types that are ordinary user content; everything else is labeled as a system message.
const SYSTEM_LABELS: Record<number, string> = {
  1: "recipient added",
  2: "recipient removed",
  3: "call",
  4: "channel name changed",
  5: "channel icon changed",
  6: "message pinned",
  7: "member joined",
  8: "server boosted",
  9: "server boosted (tier 1)",
  10: "server boosted (tier 2)",
  11: "server boosted (tier 3)",
  12: "channel followed",
  18: "thread created",
  21: "thread starter message",
  24: "automod action",
  36: "incident alert",
  46: "poll result",
};
const USER_CONTENT_TYPES = new Set([0, 19, 20, 23]);

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

export function formatTimestamp(iso: string, timeZone: string): string {
  let fmt = dateFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    dateFormatters.set(timeZone, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

export function formatUser(user: Pick<User, "id" | "username" | "bot">, detail: Detail): string {
  const bot = user.bot ? "[bot]" : "";
  const id = detail === "full" ? `(${user.id})` : "";
  return `@${cleanName(user.username)}${bot}${id}`;
}

export function channelLabel(channelId: string, entities: Entities): string {
  const ch = entities.channels.get(channelId);
  if (!ch) return `#${channelId}`;
  if (ch.type === ChannelType.DM || ch.type === ChannelType.GroupDM) {
    if (ch.name) return `group:${cleanName(ch.name)}`;
    const names = (ch.recipientIds ?? []).map((id) => entities.users.get(id)?.username ?? id);
    return names.length ? `dm:${names.map((n) => `@${cleanName(n)}`).join(",")}` : `dm:${channelId}`;
  }
  return `#${cleanName(ch.name ?? channelId)}`;
}

/** Replace <@id>, <#id>, <@&id> and custom emoji with readable text. */
export function renderMentions(content: string, msg: Pick<Message, "mentions">, entities: Entities): string {
  return content
    .replace(/<@!?(\d+)>/g, (_, id: string) => {
      const name = msg.mentions?.find((u) => u.id === id)?.username ?? entities.users.get(id)?.username;
      return name ? `@${cleanName(name)}` : `@user:${id}`;
    })
    .replace(/<#(\d+)>/g, (_, id: string) => {
      const ch = entities.channels.get(id);
      return ch?.name ? `#${cleanName(ch.name)}` : `#channel:${id}`;
    })
    .replace(/<@&(\d+)>/g, (_, id: string) => `@role:${id}`)
    .replace(/<a?:(\w+):\d+>/g, (_, name: string) => `:${name}:`);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAttachments(atts: Attachment[], detail: Detail): string {
  if (!atts.length) return "";
  const items = atts.map((a) => {
    const meta = [a.content_type, formatSize(a.size)].filter(Boolean).join(", ");
    const url = detail === "full" ? ` ${a.url}` : "";
    return `${cleanName(a.filename)} (${meta})${url}`;
  });
  return `[${atts.length} attachment${atts.length > 1 ? "s" : ""}: ${items.join("; ")}]`;
}

function formatEmbeds(embeds: Embed[], detail: Detail): string[] {
  const max = detail === "full" ? 1000 : 200;
  return embeds.flatMap((e) => {
    const text = [e.title, e.description].filter(Boolean).join(" — ");
    if (!text) return [];
    const url = detail === "full" && e.url ? ` ${e.url}` : "";
    return [`[embed: ${quote(truncate(text, max))}${url}]`];
  });
}

/** Body parts after the header: content, embeds, forwards, poll, stickers, attachments. */
function formatBody(msg: Message, ctx: FormatContext): string {
  const { entities, detail } = ctx;
  const parts: string[] = [];
  if (!USER_CONTENT_TYPES.has(msg.type)) parts.push(`[system: ${SYSTEM_LABELS[msg.type] ?? `type ${msg.type}`}]`);
  if (msg.content) parts.push(quote(renderMentions(msg.content, msg, entities)));
  parts.push(...formatEmbeds(msg.embeds ?? [], detail));
  for (const snap of msg.message_snapshots ?? []) {
    const s = snap.message;
    const inner = [
      s.content ? quote(renderMentions(s.content, msg, entities)) : "",
      ...formatEmbeds(s.embeds ?? [], detail),
      ...(s.sticker_items ?? []).map((st) => `[sticker: ${cleanName(st.name)}]`),
      formatAttachments(s.attachments ?? [], detail),
    ].filter(Boolean);
    parts.push(`[forwarded: ${inner.join(" ") || "(empty)"}]`);
  }
  if (msg.poll?.question.text) parts.push(`[poll: ${quote(msg.poll.question.text)}]`);
  for (const st of msg.sticker_items ?? []) parts.push(`[sticker: ${cleanName(st.name)}]`);
  const atts = formatAttachments(msg.attachments ?? [], detail);
  if (atts) parts.push(atts);
  return parts.join(" ");
}

function replyMarker(msg: Message, detail: Detail): string {
  const ref = msg.message_reference;
  if (!ref || (ref.type ?? 0) !== 0 || msg.type !== 19) return "";
  if (msg.referenced_message) return ` (↩ ${formatUser(msg.referenced_message.author, detail)})`;
  return ref.message_id ? ` (↩ msg:${ref.message_id})` : " (↩)";
}

function guildFor(msg: Message, ctx: FormatContext): string | null | undefined {
  if (msg.guild_id) return msg.guild_id;
  const ch = ctx.entities.channels.get(msg.channel_id);
  if (ch && ch.guildId !== undefined) return ch.guildId;
  return ctx.entities.channelGuilds?.get(msg.channel_id) ?? ctx.guildId;
}

/** One message as one logical line (content may contain newlines inside «…»). */
export function formatMessage(msg: Message, ctx: FormatContext): string {
  const time = formatTimestamp(msg.timestamp, ctx.timeZone);
  const edited = msg.edited_timestamp ? " (edited)" : "";
  const head = `[${time}] ${channelLabel(msg.channel_id, ctx.entities)} ${formatUser(msg.author, ctx.detail)}${replyMarker(msg, ctx.detail)}${edited}:`;
  const body = formatBody(msg, ctx);
  const ref = shortRef(guildFor(msg, ctx), msg.channel_id, msg.id);
  return body ? `${head} ${body} ${ref}` : `${head} ${ref}`;
}

/** Search results are message groups; the matching message has `hit: true`. */
export function searchHits(res: Pick<SearchResponse, "messages">): Message[] {
  return res.messages.flatMap((group) => {
    const hit = group.find((m) => m.hit) ?? group[0];
    return hit ? [hit] : [];
  });
}

/** Discord's totals are approximate; over 1000 they are reported as "1000+". */
export function formatTotal(total: number): string {
  return total > 1000 ? "1000+" : `~${total}`;
}

export interface RenderOptions {
  /** First line, e.g. "Search in #dev: ~42 results". The timezone note is appended by render. */
  header?: string;
  budgetTokens?: number;
  /**
   * Continuation hint given the number of messages actually rendered, e.g.
   * n => `cursor=${...}` or n => `before=${...}`; null when there is nothing more.
   */
  continuation?: (renderedCount: number) => string | null;
}

export interface Rendered {
  text: string;
  renderedCount: number;
  truncated: boolean;
}

/**
 * Render messages within a token budget (~4 chars/token). Always renders at least one message.
 * When the budget cuts the list, a truncation note with the continuation is appended;
 * otherwise the continuation (if any) is appended as a "next page" line.
 */
export function renderMessages(messages: Message[], ctx: FormatContext, opts: RenderOptions = {}): Rendered {
  const budgetChars = (opts.budgetTokens ?? DEFAULT_BUDGET_TOKENS) * CHARS_PER_TOKEN;
  const footerReserve = 300;
  const tzNote = `(times in ${ctx.timeZone})`;
  const header = opts.header ? `${opts.header} ${tzNote}` : tzNote;
  const lines = [header];
  if (messages.length === 0) lines.push("No messages.");
  let used = header.length + 1;
  let count = 0;
  for (const msg of messages) {
    const line = formatMessage(msg, ctx);
    if (count > 0 && used + line.length + 1 > budgetChars - footerReserve) break;
    lines.push(line);
    used += line.length + 1;
    count++;
  }
  const truncated = count < messages.length;
  const next = opts.continuation?.(count) ?? null;
  if (truncated) {
    lines.push(
      `[output truncated: showing ${count} of ${messages.length} messages${next ? `; continue with ${next}` : ""}]`,
    );
  } else if (next) {
    lines.push(`[more results: continue with ${next}]`);
  }
  return { text: lines.join("\n"), renderedCount: count, truncated };
}
