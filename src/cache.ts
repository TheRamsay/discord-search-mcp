// In-memory entity index filled from API responses. No eviction: one session sees few entities.

import {
  ChannelType,
  type Channel,
  type ChannelEntity,
  type Entities,
  type GuildEntity,
  type Message,
  type SearchResponse,
  type User,
  type UserEntity,
} from "./discord/types.ts";

export interface EntityStore extends Entities {
  guilds: Map<string, GuildEntity>;
  channels: Map<string, ChannelEntity>;
  users: Map<string, UserEntity>;
  /** Server IDs learned from guild search hits/messages for channels without full metadata yet. */
  channelGuilds: Map<string, string>;
}

export function createEntityStore(): EntityStore {
  return { guilds: new Map(), channels: new Map(), users: new Map(), channelGuilds: new Map() };
}

function isUser(u: unknown): u is User {
  const x = u as User | null | undefined;
  return typeof x?.id === "string" && typeof x.username === "string";
}

export function ingestUser(store: EntityStore, user: User): void {
  const prev = store.users.get(user.id);
  store.users.set(user.id, {
    id: user.id,
    username: user.username,
    globalName: user.global_name !== undefined ? user.global_name : (prev?.globalName ?? null),
  });
}

/** GET /users/@me/guilds */
export function ingestGuilds(store: EntityStore, guilds: { id: string; name: string }[]): void {
  for (const g of guilds) store.guilds.set(g.id, { id: g.id, name: g.name });
}

/** Any channel object: GET /guilds/{id}/channels, GET /users/@me/channels, threads from search. */
export function ingestChannels(store: EntityStore, channels: Channel[], guildId?: string): void {
  for (const ch of channels) {
    const isDm = ch.type === ChannelType.DM || ch.type === ChannelType.GroupDM;
    const recipients = (ch.recipients ?? []).filter(isUser);
    for (const u of recipients) ingestUser(store, u);
    store.channels.set(ch.id, {
      id: ch.id,
      type: ch.type,
      name: ch.name ?? null,
      guildId: isDm ? null : (ch.guild_id ?? guildId ?? store.channels.get(ch.id)?.guildId ?? store.channelGuilds.get(ch.id)),
      ...(isDm ? { recipientIds: recipients.map((u) => u.id) } : {}),
    });
  }
}

/** GET /users/@me/relationships */
export function ingestRelationships(store: EntityStore, relationships: { user?: unknown }[]): void {
  for (const r of relationships) if (isUser(r.user)) ingestUser(store, r.user);
}

function rememberChannelGuild(store: EntityStore, channelId: string, guildId: string): void {
  store.channelGuilds.set(channelId, guildId);
  const ch = store.channels.get(channelId);
  if (ch && ch.guildId === undefined) ch.guildId = guildId;
}

/** Authors (except webhooks), mentions, replied-to and forwarded messages. */
export function ingestMessages(store: EntityStore, messages: Message[]): void {
  for (const m of messages) {
    if (m.guild_id) rememberChannelGuild(store, m.channel_id, m.guild_id);
    if (!m.webhook_id && isUser(m.author)) ingestUser(store, m.author);
    for (const u of m.mentions ?? []) if (isUser(u)) ingestUser(store, u);
    if (m.referenced_message) ingestMessages(store, [m.referenced_message]);
    for (const s of m.message_snapshots ?? []) {
      // Snapshots usually carry no author; take it when Discord includes one.
      const author = (s.message as { author?: unknown }).author;
      if (isUser(author)) ingestUser(store, author);
    }
  }
}

/** Search response: every message in each context group, plus optional threads and members. */
export function ingestSearch(store: EntityStore, res: SearchResponse, guildId?: string): void {
  const flat = res.messages.flat();
  ingestMessages(store, flat);
  if (guildId) {
    for (const m of flat) rememberChannelGuild(store, m.channel_id, guildId);
  }
  if (res.threads) ingestChannels(store, res.threads, guildId);
  for (const member of res.members ?? []) {
    const user = (member as { user?: unknown } | null)?.user;
    if (isUser(user)) ingestUser(store, user);
  }
}
