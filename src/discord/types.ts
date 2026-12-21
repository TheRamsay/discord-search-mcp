// Subset of Discord API v9 shapes this server reads. Fields not listed are ignored.
// IDs are always strings.

export interface User {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface Attachment {
  id: string;
  filename: string;
  content_type?: string;
  size: number;
  url: string;
}

export interface Embed {
  type?: string;
  title?: string;
  description?: string;
  url?: string;
}

export interface MessageReference {
  type?: number; // 0 = reply, 1 = forward
  message_id?: string;
  channel_id?: string;
  guild_id?: string;
}

export interface MessageSnapshot {
  message: {
    content?: string;
    embeds?: Embed[];
    attachments?: Attachment[];
    sticker_items?: StickerItem[];
    timestamp?: string;
  };
}

export interface StickerItem {
  id: string;
  name: string;
}

export interface Poll {
  question: { text?: string };
}

export interface Message {
  id: string;
  type: number;
  channel_id: string;
  guild_id?: string;
  author: User;
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  mentions?: User[];
  mention_roles?: string[];
  attachments?: Attachment[];
  embeds?: Embed[];
  message_reference?: MessageReference;
  referenced_message?: Message | null;
  message_snapshots?: MessageSnapshot[];
  poll?: Poll;
  sticker_items?: StickerItem[];
  webhook_id?: string;
  pinned?: boolean;
  flags?: number;
  hit?: boolean;
}

export interface Channel {
  id: string;
  type: number;
  name?: string | null;
  guild_id?: string;
  parent_id?: string | null;
  recipients?: User[];
}

/** Body of GET /guilds/{id}/messages/search and /channels/{id}/messages/search,
 *  and of each tab result in POST /users/@me/messages/search/tabs. */
export interface SearchResponse {
  messages: Message[][];
  total_results: number;
  threads?: Channel[];
  members?: unknown[];
  doing_deep_historical_index?: boolean;
}

// Plain entity index consumed by resolve.ts and format.ts. cache.ts owns filling it.

export interface GuildEntity {
  id: string;
  name: string;
}

export interface ChannelEntity {
  id: string;
  type: number;
  /** null for DMs and group DMs without a name. */
  name: string | null;
  /** null for DMs and group DMs; undefined when the server isn't known yet. */
  guildId: string | null | undefined;
  /** User IDs of DM / group DM recipients. */
  recipientIds?: string[];
}

export interface UserEntity {
  id: string;
  username: string;
  globalName: string | null;
}

export interface Entities {
  guilds: ReadonlyMap<string, GuildEntity>;
  channels: ReadonlyMap<string, ChannelEntity>;
  users: ReadonlyMap<string, UserEntity>;
  /** Server IDs learned from guild search hits/messages for channels without full metadata yet. */
  channelGuilds?: ReadonlyMap<string, string>;
}

export const ChannelType = {
  GuildText: 0,
  DM: 1,
  GuildVoice: 2,
  GroupDM: 3,
  GuildCategory: 4,
  GuildAnnouncement: 5,
  AnnouncementThread: 10,
  PublicThread: 11,
  PrivateThread: 12,
  GuildStageVoice: 13,
  GuildForum: 15,
  GuildMedia: 16,
} as const;
