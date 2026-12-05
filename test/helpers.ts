import { readFileSync } from "node:fs";
import type { ChannelEntity, Entities, GuildEntity, UserEntity } from "../src/discord/types.ts";

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")) as T;
}

export function entities(
  e: { guilds?: GuildEntity[]; channels?: ChannelEntity[]; users?: UserEntity[] } = {},
): Entities {
  return {
    guilds: new Map((e.guilds ?? []).map((g) => [g.id, g])),
    channels: new Map((e.channels ?? []).map((c) => [c.id, c])),
    users: new Map((e.users ?? []).map((u) => [u.id, u])),
  };
}
