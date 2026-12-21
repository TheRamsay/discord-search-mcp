import { describe, expect, it } from "vitest";
import {
  createEntityStore,
  ingestChannels,
  ingestGuilds,
  ingestMessages,
  ingestRelationships,
  ingestSearch,
} from "../src/cache.ts";
import { resolveChannel, resolveUser } from "../src/discord/resolve.ts";
import type { Channel, Message, SearchResponse, User } from "../src/discord/types.ts";
import { fixture } from "./helpers.ts";

const u = (id: string, username: string, global_name: string | null = null): User => ({ id, username, global_name });

function msg(over: Partial<Message>): Message {
  return { id: "1", type: 0, channel_id: "c", author: u("1", "a"), content: "", timestamp: "2026-01-01T00:00:00Z", ...over };
}

describe("cache ingestion", () => {
  it("ingests authors and mentions from channel messages", () => {
    const store = createEntityStore();
    const messages = fixture<Message[]>("channel-messages.json");
    ingestMessages(store, messages);
    const expected = new Set(messages.flatMap((m) => [m.author.id, ...(m.mentions ?? []).map((x) => x.id)]));
    expect(new Set(store.users.keys())).toEqual(expected);
    const a = messages[0]!.author;
    expect(store.users.get(a.id)).toEqual({ id: a.id, username: a.username, globalName: a.global_name ?? null });
    expect(resolveUser(a.username, store)).toEqual({ ok: true, id: a.id });
  });

  it("skips webhook authors", () => {
    const store = createEntityStore();
    const messages = fixture<Message[]>("channel-messages-webhook.json");
    ingestMessages(store, messages);
    for (const m of messages.filter((m) => m.webhook_id)) expect(store.users.has(m.author.id)).toBe(false);
  });

  it("ingests every message of a search response, plus threads and members", () => {
    const store = createEntityStore();
    const res = fixture<SearchResponse>("guild-search.json");
    ingestSearch(store, {
      ...res,
      threads: [{ id: "500000000000000001", type: 11, name: "bug thread", parent_id: "c" }],
      members: [{ user: u("600000000000000001", "member1", "Member One") }, { nick: "no user" }],
    }, "400000000000000001");
    for (const m of res.messages.flat()) expect(store.users.has(m.author.id)).toBe(true);
    expect(store.users.get("600000000000000001")?.globalName).toBe("Member One");
    expect(store.channels.get("500000000000000001")).toEqual({
      id: "500000000000000001",
      type: 11,
      name: "bug thread",
      guildId: "400000000000000001",
    });
  });

  it("ingests mentions fixture", () => {
    const store = createEntityStore();
    const messages = fixture<Message[]>("mentions.json");
    ingestMessages(store, messages);
    for (const m of messages) expect(store.users.has(m.author.id) || !!m.webhook_id).toBe(true);
  });

  it("ingests referenced messages and snapshot authors when present", () => {
    const store = createEntityStore();
    ingestMessages(store, [
      msg({
        referenced_message: msg({ author: u("2", "replied"), mentions: [u("3", "deep")] }),
        message_snapshots: [{ message: { content: "fwd", author: u("4", "fwd_author") } as never }, { message: { content: "x" } }],
      }),
    ]);
    expect([...store.users.keys()].sort()).toEqual(["1", "2", "3", "4"]);
  });

  it("keeps a known global name when a later user object omits it", () => {
    const store = createEntityStore();
    ingestMessages(store, [msg({ author: u("1", "a", "Alice") })]);
    ingestMessages(store, [msg({ author: { id: "1", username: "a" } })]);
    expect(store.users.get("1")?.globalName).toBe("Alice");
  });

  it("ingests guilds, guild channels, DMs and relationships", () => {
    const store = createEntityStore();
    ingestGuilds(store, [{ id: "g1", name: "Guild" }]);
    ingestChannels(store, [{ id: "c1", type: 0, name: "general" } as Channel], "g1");
    ingestChannels(store, [
      { id: "d1", type: 1, recipients: [u("7", "bob", "Bob")] },
      { id: "d2", type: 3, name: "crew", recipients: [u("7", "bob"), u("8", "carol")] },
    ]);
    ingestRelationships(store, [{ user: u("9", "dave") }, {}]);
    expect(store.guilds.get("g1")).toEqual({ id: "g1", name: "Guild" });
    expect(store.channels.get("c1")).toEqual({ id: "c1", type: 0, name: "general", guildId: "g1" });
    expect(store.channels.get("d1")).toEqual({ id: "d1", type: 1, name: null, guildId: null, recipientIds: ["7"] });
    expect(store.channels.get("d2")?.recipientIds).toEqual(["7", "8"]);
    expect(store.users.has("9")).toBe(true);
    expect(resolveChannel("@carol", store)).toEqual({ ok: true, id: "d2" });
  });

  it("keeps unknown thread guild as undefined instead of null, and backfills from guild search", () => {
    const store = createEntityStore();
    ingestChannels(store, [{ id: "t1", type: 11, name: "bug" } as Channel]);
    expect(store.channels.get("t1")?.guildId).toBeUndefined();

    ingestSearch(
      store,
      { total_results: 1, messages: [[msg({ channel_id: "t1" }), msg({ channel_id: "c2" })]] },
      "g1",
    );
    expect(store.channels.get("t1")?.guildId).toBe("g1");
    expect(store.channelGuilds.get("c2")).toBe("g1");
  });
});
