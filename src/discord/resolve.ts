import { parseDiscordLink } from "./links.ts";
import { isSnowflake } from "./snowflake.ts";
import { ChannelType, type ChannelEntity, type Entities } from "./types.ts";

export interface Candidate {
  id: string;
  label: string;
}

export type Resolved =
  | { ok: true; id: string }
  | { ok: false; reason: "ambiguous" | "not_found"; message: string; candidates: Candidate[] };

const MAX_CANDIDATES = 10;

function norm(s: string): string {
  return s.normalize("NFKC").trim().toLowerCase();
}

/**
 * Exact (case-insensitive) match wins; several exact matches are ambiguous; no exact match is
 * not_found with near matches as suggestions. An exact match on `uniqueName` (e.g. username,
 * which Discord keeps unique) beats matches on other names.
 */
function pick<T extends { id: string }>(
  query: string,
  items: Iterable<T>,
  names: (item: T) => (string | null | undefined)[],
  label: (item: T) => string,
  notFound: string,
  uniqueName?: (item: T) => string,
): Resolved {
  const q = norm(query);
  const exact: T[] = [];
  const partial: T[] = [];
  for (const item of items) {
    if (uniqueName && norm(uniqueName(item)) === q) return { ok: true, id: item.id };
    const ns = names(item).filter((n): n is string => !!n).map(norm);
    if (ns.includes(q)) exact.push(item);
    else if (q && ns.some((n) => n.includes(q))) partial.push(item);
  }
  if (exact.length === 1) return { ok: true, id: exact[0]!.id };
  const toCandidates = (xs: T[]) => xs.slice(0, MAX_CANDIDATES).map((x) => ({ id: x.id, label: label(x) }));
  if (exact.length > 1) {
    const candidates = toCandidates(exact);
    return {
      ok: false,
      reason: "ambiguous",
      message: `"${query}" matches ${exact.length} entries; pass one of these IDs: ${candidates.map((c) => `${c.label} = ${c.id}`).join("; ")}`,
      candidates,
    };
  }
  const candidates = toCandidates(partial);
  const hint = candidates.length ? ` Similar: ${candidates.map((c) => `${c.label} = ${c.id}`).join("; ")}.` : "";
  return { ok: false, reason: "not_found", message: `${notFound}${hint}`, candidates };
}

const MENTION = /^<(@!?|#|@&)(\d{17,20})>$/;

function directId(input: string, mentionPrefix: string[]): string | null {
  const s = input.trim();
  if (isSnowflake(s)) return s;
  const m = MENTION.exec(s);
  return m && mentionPrefix.includes(m[1]!) ? m[2]! : null;
}

export function resolveGuild(input: string, entities: Entities): Resolved {
  const id = directId(input, []);
  if (id) return { ok: true, id };
  const link = parseDiscordLink(input);
  if (link) {
    if (link.guildId) return { ok: true, id: link.guildId };
    return {
      ok: false,
      reason: "not_found",
      message:
        link.guildId === null
          ? "that link points to a DM, not a server; use scope=dms or scope=channel"
          : "that ref doesn't include a server ID; pass a server name, ID or full link",
      candidates: [],
    };
  }
  return pick(
    input,
    entities.guilds.values(),
    (g) => [g.name],
    (g) => g.name,
    `server "${input}" not found; use discord_list(kind=guilds) to see servers, or pass a server ID or link`,
  );
}

function channelDisplay(ch: ChannelEntity, entities: Entities): string {
  if (ch.type === ChannelType.DM || ch.type === ChannelType.GroupDM) {
    const names = (ch.recipientIds ?? []).map((id) => `@${entities.users.get(id)?.username ?? id}`);
    return ch.name ? `group ${ch.name} (${names.join(", ")})` : `DM ${names.join(", ")}`;
  }
  const guild = ch.guildId ? entities.guilds.get(ch.guildId)?.name ?? ch.guildId : "?";
  return `#${ch.name ?? ch.id} in ${guild}`;
}

/**
 * Channel or DM by ID, <#id>, link, `#name`, or DM recipient name (`@user`).
 * `guildId` restricts name matching to one server.
 */
export function resolveChannel(input: string, entities: Entities, opts: { guildId?: string } = {}): Resolved {
  const id = directId(input, ["#"]);
  if (id) return { ok: true, id };
  const link = parseDiscordLink(input);
  if (link) {
    if (link.kind !== "guild") return { ok: true, id: link.channelId };
    return { ok: false, reason: "not_found", message: "that link points to a server, not a channel; use discord_list(kind=channels, guild=…)", candidates: [] };
  }
  const s = input.trim();
  const wantsDm = s.startsWith("@");
  const query = s.replace(/^[#@]/, "");
  const pool = [...entities.channels.values()].filter((ch) => {
    const isDm = ch.type === ChannelType.DM || ch.type === ChannelType.GroupDM;
    if (wantsDm) return isDm;
    return opts.guildId ? ch.guildId === opts.guildId : true;
  });
  const where = opts.guildId ? `guild=${opts.guildId}` : "guild=…";
  return pick(
    query,
    pool,
    (ch) => [ch.name, ...(ch.recipientIds ?? []).flatMap((uid) => {
      const u = entities.users.get(uid);
      return u ? [u.username, u.globalName] : [];
    })],
    (ch) => channelDisplay(ch, entities),
    wantsDm
      ? `DM with "${query}" not found; use discord_list(kind=dms), or pass a channel ID or link`
      : `channel "${query}" not found; use discord_list(kind=channels, ${where}), or pass a channel ID or link`,
  );
}

/** User by ID, <@id>, username or global name. The cache only knows users seen in earlier responses. */
export function resolveUser(input: string, entities: Entities): Resolved {
  const id = directId(input, ["@", "@!"]);
  if (id) return { ok: true, id };
  const query = input.trim().replace(/^@/, "");
  return pick(
    query,
    entities.users.values(),
    (u) => [u.username, u.globalName],
    (u) => (u.globalName ? `@${u.username} (${u.globalName})` : `@${u.username}`),
    `user "${query}" is not in the cache (Discord can't look users up by name); pass a user ID, ` +
      `or first read/search messages where they appear (detail=full shows author IDs)`,
    (u) => u.username,
  );
}
