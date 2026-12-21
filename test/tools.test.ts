import { describe, expect, it } from "vitest";
import { createEntityStore, type EntityStore } from "../src/cache.ts";
import { DiscordError, type DiscordClient, type RequestOptions } from "../src/client.ts";
import type { Message, SearchResponse } from "../src/discord/types.ts";
import { createToolDeps, executeTool, type ToolDef } from "../src/tools/common.ts";
import { listTool } from "../src/tools/list.ts";
import { mentionsTool } from "../src/tools/mentions.ts";
import { readTool } from "../src/tools/read.ts";
import { DMS_TABS_UNVERIFIED, searchTool } from "../src/tools/search.ts";
import { fixture } from "./helpers.ts";

interface Req {
  method: string;
  path: string;
  query: URLSearchParams;
  opts: RequestOptions;
}

type Route = (req: Req) => unknown;

function fakeClient(routes: Record<string, Route>) {
  const calls: Req[] = [];
  const client: DiscordClient = {
    async request<T>(method: "GET" | "POST", path: string, opts: RequestOptions = {}): Promise<T> {
      const q = opts.query;
      const query =
        q instanceof URLSearchParams
          ? q
          : new URLSearchParams(Object.entries(q ?? {}).filter(([, v]) => v !== undefined).map(([k, v]): [string, string] => [k, String(v)]));
      const req = { method, path, query, opts };
      calls.push(req);
      const route = routes[`${method} ${path}`];
      if (!route) throw new Error(`unexpected ${method} ${path}`);
      return route(req) as T;
    },
    isGuildDenied: () => false,
  };
  return { client, calls };
}

const GUILD = "111111111111111111";
const CHANNEL = "461548922081000049";
const logs: string[] = [];

async function call<S extends Parameters<typeof executeTool>[0]["inputSchema"]>(
  tool: ToolDef<S>,
  rawArgs: unknown,
  routes: Record<string, Route>,
  store: EntityStore = createEntityStore(),
) {
  const { client, calls } = fakeClient(routes);
  const deps = createToolDeps(client, store, "Europe/Prague");
  const result = await executeTool(tool, tool.inputSchema.parse(rawArgs), deps, undefined, (m) => logs.push(m));
  return { text: result.content[0]!.text, isError: result.isError === true, calls, deps };
}

function cursorFrom(text: string): string {
  const m = /cursor=(\S+)\]/.exec(text);
  if (!m) throw new Error(`no cursor in:\n${text}`);
  return m[1]!;
}

describe("discord_search", () => {
  const search = fixture<SearchResponse>("guild-search.json");
  const hitIds = search.messages.map((g) => (g.find((m) => m.hit) ?? g[0])!.id);

  it("pages by time with a max_id cursor", async () => {
    const routes = { [`GET /guilds/${GUILD}/messages/search`]: () => search };
    const first = await call(searchTool, { scope: "guild", guild: GUILD, content: "deploy" }, routes);
    expect(first.isError).toBe(false);
    expect(first.text).toContain("~269 results");
    expect(first.calls[0]!.query.get("content")).toBe("deploy");
    expect(first.calls[0]!.query.get("max_id")).toBeNull();

    const cursor = cursorFrom(first.text);
    const second = await call(searchTool, { scope: "guild", guild: GUILD, content: "deploy", cursor }, routes);
    expect(second.calls[0]!.query.get("max_id")).toBe(hitIds[hitIds.length - 1]);
    expect(second.calls[0]!.query.get("offset")).toBe("0");
  });

  it("pages by relevance with an offset cursor", async () => {
    const routes = { [`GET /guilds/${GUILD}/messages/search`]: () => search };
    const first = await call(searchTool, { scope: "guild", guild: GUILD, sort: "relevance" }, routes);
    const second = await call(searchTool, { scope: "guild", guild: GUILD, sort: "relevance", cursor: cursorFrom(first.text) }, routes);
    expect(second.calls[0]!.query.get("sort_by")).toBe("relevance");
    expect(second.calls[0]!.query.get("offset")).toBe(String(hitIds.length));
  });

  it("resolves a server name after loading the server list once", async () => {
    const routes = {
      "GET /users/@me/guilds": () => [{ id: GUILD, name: "Test Server" }],
      [`GET /guilds/${GUILD}/messages/search`]: () => search,
    };
    const r = await call(searchTool, { scope: "guild", guild: "test server" }, routes);
    expect(r.isError).toBe(false);
    expect(r.calls.map((c) => c.path)).toEqual(["/users/@me/guilds", `/guilds/${GUILD}/messages/search`]);
    expect(r.text).toContain("server «Test Server»");
  });

  it("lists candidates for an ambiguous name and sends no search", async () => {
    const store = createEntityStore();
    store.guilds.set("222222222222222222", { id: "222222222222222222", name: "Dev" });
    store.guilds.set("333333333333333333", { id: "333333333333333333", name: "dev" });
    const r = await call(searchTool, { scope: "guild", guild: "dev" }, {}, store);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("222222222222222222");
    expect(r.text).toContain("333333333333333333");
    expect(r.calls).toEqual([]);
  });

  it("maps a Discord error to an actionable text result", async () => {
    const routes = {
      [`GET /guilds/${GUILD}/messages/search`]: () => {
        throw new DiscordError("forbidden", `no access to channel ${CHANNEL} (or server ${GUILD}) (403); pick another one`, 403);
      },
    };
    const r = await call(searchTool, { scope: "channel", channel: CHANNEL, guild: GUILD }, routes);
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`Discord error (forbidden): no access to channel ${CHANNEL} (or server ${GUILD}) (403); pick another one`);
  });

  describe("scope=channel", () => {
    const DM = "444444444444444444";
    const THREAD = "666666666666666666";
    const dm = { id: DM, type: 1, recipients: [{ id: "555555555555555555", username: "alice" }] };
    const guildSearch = { [`GET /guilds/${GUILD}/messages/search`]: () => search };

    it("searches a server channel through the guild route and pages on it", async () => {
      const first = await call(searchTool, { scope: "channel", channel: CHANNEL, guild: GUILD, content: "zkouška" }, guildSearch);
      expect(first.isError).toBe(false);
      expect(first.calls.map((c) => c.path)).toEqual([`/guilds/${GUILD}/messages/search`]);
      expect(first.calls[0]!.query.getAll("channel_id")).toEqual([CHANNEL]);
      expect(first.calls[0]!.query.get("content")).toBe("zkouška");

      const cursor = cursorFrom(first.text);
      const second = await call(searchTool, { scope: "channel", channel: CHANNEL, guild: GUILD, content: "zkouška", cursor }, guildSearch);
      expect(second.calls.map((c) => c.path)).toEqual([`/guilds/${GUILD}/messages/search`]);
      expect(second.calls[0]!.query.getAll("channel_id")).toEqual([CHANNEL]);
      expect(second.calls[0]!.query.get("max_id")).toBe(hitIds[hitIds.length - 1]);
    });

    it("takes the server from a channel link or ref", async () => {
      for (const channel of [`https://discord.com/channels/${GUILD}/${CHANNEL}`, `‹${GUILD}/${CHANNEL}›`]) {
        const r = await call(searchTool, { scope: "channel", channel }, guildSearch);
        expect(r.isError).toBe(false);
        expect(r.calls.map((c) => c.path)).toEqual([`/guilds/${GUILD}/messages/search`]);
        expect(r.calls[0]!.query.getAll("channel_id")).toEqual([CHANNEL]);
      }
    });

    it("takes the server from the cache, even for a thread cached without one", async () => {
      const store = createEntityStore();
      store.channels.set(CHANNEL, { id: CHANNEL, type: 0, name: "general", guildId: GUILD });
      const cached = await call(searchTool, { scope: "channel", channel: CHANNEL }, guildSearch, store);
      expect(cached.calls.map((c) => c.path)).toEqual([`/guilds/${GUILD}/messages/search`]);

      store.channels.set(THREAD, { id: THREAD, type: 11, name: "thread", guildId: undefined });
      const threadHit: SearchResponse = {
        total_results: 1,
        messages: [[{ ...search.messages[0]![0]!, channel_id: THREAD }]],
      };
      const thread = await call(
        searchTool,
        { scope: "channel", channel: THREAD, guild: GUILD },
        { [`GET /guilds/${GUILD}/messages/search`]: () => threadHit },
        store,
      );
      expect(thread.calls.map((c) => c.path)).toEqual([`/guilds/${GUILD}/messages/search`]);
      expect(thread.calls[0]!.query.getAll("channel_id")).toEqual([THREAD]);
      expect(thread.text).toContain(`‹${GUILD}/${THREAD}/`);
      expect(thread.text).not.toContain("‹@me/");
      expect(store.channels.get(THREAD)?.guildId).toBe(GUILD);
    });

    it("remembers a channel's server from earlier search hits for bare-ID follow-ups", async () => {
      const store = createEntityStore();
      const first = await call(searchTool, { scope: "guild", guild: GUILD, content: "x" }, guildSearch, store);
      expect(first.isError).toBe(false);
      const second = await call(searchTool, { scope: "channel", channel: CHANNEL, content: "x" }, guildSearch, store);
      expect(second.isError).toBe(false);
      expect(second.calls.map((c) => c.path)).toEqual([`/guilds/${GUILD}/messages/search`]);
      expect(second.calls[0]!.query.getAll("channel_id")).toEqual([CHANNEL]);
    });

    it("rejects a mismatched guild or a server channel in scope=dms", async () => {
      const OTHER_GUILD = "999999999999999999";
      const mismatch = await call(
        searchTool,
        { scope: "channel", channel: `https://discord.com/channels/${GUILD}/${CHANNEL}`, guild: OTHER_GUILD },
        {},
      );
      expect(mismatch.isError).toBe(true);
      expect(mismatch.text).toContain(GUILD);
      expect(mismatch.text).toContain(OTHER_GUILD);

      const dmWithGuild = await call(
        searchTool,
        { scope: "channel", channel: `https://discord.com/channels/@me/${DM}`, guild: GUILD },
        {},
      );
      expect(dmWithGuild.isError).toBe(true);
      expect(dmWithGuild.text).toContain("DM");

      const serverInDms = await call(
        searchTool,
        { scope: "dms", channel: `https://discord.com/channels/${GUILD}/${CHANNEL}` },
        {},
      );
      expect(serverInDms.isError).toBe(true);
      expect(serverInDms.text).toContain('scope="channel"');
    });

    it("keeps the channel route for a DM", async () => {
      const routes = {
        "GET /users/@me/channels": () => [dm],
        [`GET /channels/${DM}/messages/search`]: () => search,
      };
      const bare = await call(searchTool, { scope: "channel", channel: DM, content: "x" }, routes);
      expect(bare.isError).toBe(false);
      expect(bare.calls.map((c) => c.path)).toEqual(["/users/@me/channels", `/channels/${DM}/messages/search`]);
      expect(bare.calls[1]!.query.get("channel_id")).toBeNull();
      expect(bare.calls[1]!.opts.guildId).toBeNull();

      const link = await call(searchTool, { scope: "channel", channel: `https://discord.com/channels/@me/${DM}` }, routes);
      expect(link.calls.map((c) => c.path)).toEqual([`/channels/${DM}/messages/search`]);

      const dms = await call(searchTool, { scope: "dms", channel: DM }, routes);
      expect(dms.calls.map((c) => c.path)).toEqual([`/channels/${DM}/messages/search`]);
    });

    it("asks for the server when a bare channel ID is neither cached nor a DM", async () => {
      const routes = { "GET /users/@me/channels": () => [dm] };
      for (const channel of [CHANNEL, `‹?/${CHANNEL}›`]) {
        const r = await call(searchTool, { scope: "channel", channel }, routes);
        expect(r.isError).toBe(true);
        expect(r.text).toContain("`guild`");
        expect(r.text).toContain(`https://discord.com/channels/<server>/<channel>`);
        expect(r.calls.map((c) => c.path)).toEqual(["/users/@me/channels"]);
      }
    });
  });

  it("rejects a bad cursor without a stack trace", async () => {
    const r = await call(searchTool, { scope: "guild", guild: GUILD, cursor: "nonsense" }, {});
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^invalid cursor/);
    expect(r.text).not.toContain("    at ");
  });

  it("reports the all-DM search as unverified when Discord rejects it", async () => {
    const routes = {
      "POST /users/@me/messages/search/tabs": () => {
        throw new DiscordError("http", "Discord returned 400 for POST /users/@me/messages/search/tabs", 400);
      },
    };
    const r = await call(searchTool, { scope: "dms", content: "x" }, routes);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(DMS_TABS_UNVERIFIED);
  });
});

describe("discord_read", () => {
  const page = fixture<Message[]>("channel-messages.json");
  const LINK_GUILD = "222222222222222222";

  it("reads around a message link, oldest first", async () => {
    const target = page[5]!;
    const routes = { [`GET /channels/${target.channel_id}/messages`]: () => page };
    const r = await call(readTool, { target: `https://discord.com/channels/${LINK_GUILD}/${target.channel_id}/${target.id}` }, routes);
    expect(r.isError).toBe(false);
    const q = r.calls[0]!.query;
    expect(q.get("around")).toBe(target.id);
    expect(q.get("limit")).toBe("50");
    expect(r.calls[0]!.opts.guildId).toBe(LINK_GUILD);
    const ids = [...r.text.matchAll(/‹[^/]+\/\d+\/(\d+)›/g)].map((m) => BigInt(m[1]!));
    expect(ids.length).toBe(page.length);
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? -1 : 1)));
    expect(r.text).toMatch(/continue with before=\d+ \(older\) or after=\d+ \(newer\)/);
  });

  it("refuses before= together with a message link", async () => {
    const m = page[0]!;
    const r = await call(readTool, { target: `‹@me/${m.channel_id}/${m.id}›`, before: m.id }, {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("around");
  });
});

describe("discord_list and discord_mentions", () => {
  it("resolves a DM by recipient name after loading DMs", async () => {
    const dm = { id: "444444444444444444", type: 1, recipients: [{ id: "555555555555555555", username: "alice" }] };
    const routes = {
      "GET /users/@me/channels": () => [dm],
      [`GET /channels/${dm.id}/messages`]: () => [],
    };
    const r = await call(readTool, { target: "@alice" }, routes);
    expect(r.isError).toBe(false);
    expect(r.calls.map((c) => c.path)).toEqual(["/users/@me/channels", `/channels/${dm.id}/messages`]);
    expect(r.text).toContain("dm:@alice");
  });

  it("requires query for threads", async () => {
    const r = await call(listTool, { kind: "threads", channel: CHANNEL }, {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("query");
  });

  it("states the 7-day window", async () => {
    expect(mentionsTool.description).toContain("7 days");
    const r = await call(mentionsTool, {}, { "GET /users/@me/mentions": () => fixture("mentions.json") });
    expect(r.calls[0]!.query.toString()).toBe("limit=25&roles=true&everyone=true");
    expect(r.isError).toBe(false);
  });
});
