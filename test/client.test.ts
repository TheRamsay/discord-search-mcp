import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BREAKER_THRESHOLD, DiscordError, MAX_SEARCH_ATTEMPTS, matchRoute } from "../src/client.ts";
import { CAPTURED_PROPS, NOW, configDir, harness, json, type Handler } from "./client-harness.ts";

const G = "100000000000000001";
const C = "200000000000000002";
const C2 = "200000000000000003";
const ok: Handler = () => json({ ok: true });

async function rejects(p: Promise<unknown>): Promise<DiscordError> {
  const err = await p.then(
    () => {
      throw new Error("expected rejection");
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DiscordError);
  return err as DiscordError;
}

describe("allowlist", () => {
  it.each([
    ["POST", `/channels/${C}/messages`],
    ["GET", `/channels/${C}/messages/${C2}`],
    ["GET", `/guilds/${G}/members`],
    ["GET", `/guilds/${G}/members/search`],
    ["GET", `/channels/${C}/threads/active`],
    ["DELETE", `/channels/${C}/messages`],
    ["GET", "/users/@me/messages/search/tabs"],
    ["GET", `/channels/${C}/messages?limit=5`],
    ["GET", "/channels/abc/messages"],
    ["GET", `/channels/${C}/../../users/@me`],
  ])("rejects %s %s before any I/O", async (method, path) => {
    const h = harness();
    const err = await rejects(h.client.request(method as "GET", path));
    expect(err.code).toBe("route_not_allowed");
    expect(h.calls).toHaveLength(0);
  });

  it("extracts ids and flags search routes", () => {
    expect(matchRoute("GET", `/guilds/${G}/messages/search`)).toMatchObject({ guildId: G, search: true });
    expect(matchRoute("GET", `/channels/${C}/messages`)).toMatchObject({ channelId: C, search: false });
    expect(matchRoute("POST", "/users/@me/messages/search/tabs")).toMatchObject({ search: true });
  });

  it("rejects a body on GET", async () => {
    const h = harness();
    expect((await rejects(h.client.request("GET", "/users/@me", { body: {} }))).code).toBe("route_not_allowed");
  });
});

describe("request", () => {
  it("builds the v9 URL with query and POSTs JSON only on the tabs route", async () => {
    const h = harness({ handlers: [ok, ok] });
    await h.client.request("GET", `/channels/${C}/messages`, { query: { limit: 50, before: undefined } });
    await h.client.request("POST", "/users/@me/messages/search/tabs", {
      query: new URLSearchParams({ a: "1" }),
      body: { tabs: {} },
    });
    expect(h.calls[0]!.url).toBe(`https://discord.com/api/v9/channels/${C}/messages?limit=50`);
    expect(h.calls[1]!.init.method).toBe("POST");
    expect(h.calls[1]!.init.body).toBe('{"tabs":{}}');
    expect(h.calls[1]!.headers["content-type"]).toBe("application/json");
  });

  it("serializes concurrent requests", async () => {
    let release!: () => void;
    const h = harness({
      handlers: [
        () => new Promise<Response>((r) => (release = () => r(json({ n: 1 })))),
        () => json({ n: 2 }),
      ],
    });
    const a = h.client.request("GET", "/users/@me");
    const b = h.client.request("GET", "/users/@me/guilds");
    await new Promise((r) => setTimeout(r, 20));
    expect(h.calls).toHaveLength(1);
    release();
    expect(await a).toEqual({ n: 1 });
    expect(await b).toEqual({ n: 2 });
    expect(h.calls).toHaveLength(2);
  });

  it("adds jitter before every request", async () => {
    const h = harness({ handlers: [ok, ok] });
    await h.client.request("GET", "/users/@me");
    await h.client.request("GET", "/users/@me");
    expect(h.sleeps).toEqual([50, 50]);
  });
});

describe("rate limits", () => {
  it("waits for an exhausted bucket to reset", async () => {
    const h = harness({
      handlers: [
        () => json([], 200, { "x-ratelimit-bucket": "b1", "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "2.5" }),
        ok,
      ],
    });
    await h.client.request("GET", `/channels/${C}/messages`);
    await h.client.request("GET", `/channels/${C}/messages`);
    expect(h.waits()).toEqual([2500]);
  });

  it("does not wait on a bucket with requests left", async () => {
    const h = harness({
      handlers: [() => json([], 200, { "x-ratelimit-bucket": "b1", "x-ratelimit-remaining": "3", "x-ratelimit-reset-after": "2" }), ok],
    });
    await h.client.request("GET", `/channels/${C}/messages`);
    await h.client.request("GET", `/channels/${C}/messages`);
    expect(h.waits()).toEqual([]);
  });

  it("retries after 429 retry_after, including global limits", async () => {
    const h = harness({
      handlers: [
        () => json({ retry_after: 1.5, global: false }, 429),
        () => json({ retry_after: 0.25, global: true }, 429),
        () => json({ done: true }),
      ],
    });
    expect(await h.client.request("GET", "/users/@me")).toEqual({ done: true });
    expect(h.waits()).toEqual([1500, 250]);
    expect(h.logs.some((l) => l.includes("(global)"))).toBe(true);
  });

  it("gives up after repeated 429s", async () => {
    const h = harness({ handlers: Array(10).fill(() => json({ retry_after: 1 }, 429)) });
    expect((await rejects(h.client.request("GET", "/users/@me"))).code).toBe("rate_limited");
    expect(h.calls).toHaveLength(4);
  });
});

describe("202 on search", () => {
  it("waits retry_after, or 5 s when missing or 0", async () => {
    const h = harness({
      handlers: [() => json({ retry_after: 2 }, 202), () => json({ retry_after: 0 }, 202), () => json({}, 202), () => json({ total_results: 1 })],
    });
    expect(await h.client.request("GET", `/guilds/${G}/messages/search`)).toEqual({ total_results: 1 });
    expect(h.waits()).toEqual([2000, 5000, 5000]);
  });

  it(`stops after ${MAX_SEARCH_ATTEMPTS} attempts`, async () => {
    const h = harness({ handlers: Array(10).fill(() => json({ retry_after: 1 }, 202)) });
    expect((await rejects(h.client.request("GET", `/channels/${C}/messages/search`))).code).toBe("search_not_ready");
    expect(h.calls).toHaveLength(MAX_SEARCH_ATTEMPTS);
  });
});

describe("auth failures", () => {
  it("on 401 re-reads the token file once and retries with the new token", async () => {
    const dir = configDir({ token: "tok-old", buildCache: { build_number: 1, fetched_at: NOW } });
    const h = harness({
      dir,
      handlers: [
        () => {
          writeFileSync(join(dir, "token"), "tok-new\n");
          return json({ message: "401: Unauthorized" }, 401);
        },
        () => json({ id: "me" }),
      ],
    });
    expect(await h.client.request("GET", "/users/@me")).toEqual({ id: "me" });
    expect(h.calls.map((c) => c.headers.authorization)).toEqual(["tok-old", "tok-new"]);
  });

  it("stops with token_invalid when the token file is unchanged, without more calls", async () => {
    const h = harness({ handlers: [() => json({}, 401)] });
    const err = await rejects(h.client.request("GET", "/users/@me"));
    expect(err.code).toBe("token_invalid");
    expect(err.message).toMatch(/fresh token/);
    expect(h.calls).toHaveLength(1);
    expect((await rejects(h.client.request("GET", "/users/@me"))).code).toBe("token_invalid");
    expect(h.calls).toHaveLength(1);
  });

  it("stops after a second 401 with the re-read token", async () => {
    const dir = configDir({ token: "a", buildCache: { build_number: 1, fetched_at: NOW } });
    const h = harness({
      dir,
      handlers: [
        () => {
          writeFileSync(join(dir, "token"), "b");
          return json({}, 401);
        },
        () => json({}, 401),
      ],
    });
    expect((await rejects(h.client.request("GET", "/users/@me"))).code).toBe("token_invalid");
    expect(h.calls).toHaveLength(2);
  });

  it("remembers 403 channels and refuses them without a call", async () => {
    const h = harness({ handlers: [() => json({ message: "Missing Access" }, 403), ok] });
    expect((await rejects(h.client.request("GET", `/channels/${C}/messages`))).code).toBe("forbidden");
    const again = await rejects(h.client.request("GET", `/channels/${C}/messages/search`));
    expect(again.code).toBe("forbidden");
    expect(h.calls).toHaveLength(1);
    await h.client.request("GET", `/channels/${C2}/messages`);
    expect(h.calls).toHaveLength(2);
  });

  const forbid = () => json({ message: "Missing Access" }, 403);
  const guildSearch = (h: ReturnType<typeof harness>, ...channels: string[]) =>
    h.client.request("GET", `/guilds/${G}/messages/search`, {
      query: new URLSearchParams(channels.map((id): [string, string] => ["channel_id", id])),
    });

  it("remembers the channel, not the server, on a channel-filtered search 403", async () => {
    const h = harness({ handlers: [forbid, ok] });
    const err = await rejects(guildSearch(h, C));
    expect(err.code).toBe("forbidden");
    expect(err.message).toContain(C);
    // More repeats than the breaker threshold: none may reach Discord or count toward it.
    for (let i = 0; i < BREAKER_THRESHOLD; i++) {
      const again = await rejects(guildSearch(h, C));
      expect(again.code).toBe("forbidden");
      expect(again.message).toContain(`channel ${C}`);
    }
    expect(h.calls).toHaveLength(1);
    await guildSearch(h, C2);
    expect(h.calls).toHaveLength(2);
  });

  it("refuses a guild search filtered to a channel that returned 403 on another route", async () => {
    const h = harness({ handlers: [forbid, ok] });
    await rejects(h.client.request("GET", `/channels/${C}/messages`));
    for (const channels of [[C], [C2, C]]) {
      const err = await rejects(guildSearch(h, ...channels));
      expect(err.code).toBe("forbidden");
      expect(err.message).toContain(`channel ${C}`);
    }
    expect(h.calls).toHaveLength(1);
    await guildSearch(h, C2);
    expect(h.calls).toHaveLength(2);
  });

  it("keeps the server usable when the forbidden channel shares the server's ID", async () => {
    const h = harness({ handlers: [forbid, ok] });
    await rejects(guildSearch(h, G));
    expect((await rejects(guildSearch(h, G))).message).toContain(`channel ${G}`);
    await guildSearch(h, C2);
    expect(h.calls).toHaveLength(2);
  });

  it("remembers no channel when a search filtered to several returns 403", async () => {
    const h = harness({ handlers: [forbid, ok, ok] });
    expect((await rejects(guildSearch(h, C, C2))).code).toBe("forbidden");
    await guildSearch(h, C);
    await guildSearch(h, C2);
    expect(h.calls).toHaveLength(3);
  });

  it("opens the breaker after a burst of 403s and refuses everything", async () => {
    const ids = Array.from({ length: BREAKER_THRESHOLD }, (_, i) => `30000000000000000${i}`);
    const h = harness({ handlers: ids.map(() => () => json({}, 403)) });
    for (const id of ids) await rejects(h.client.request("GET", `/channels/${id}/messages`));
    const err = await rejects(h.client.request("GET", "/users/@me"));
    expect(err.code).toBe("breaker_open");
    expect(err.message).toMatch(/restart/);
    expect(h.calls).toHaveLength(BREAKER_THRESHOLD);
  });

  it("does not open the breaker for 403s spread beyond the window", async () => {
    const ids = Array.from({ length: BREAKER_THRESHOLD }, (_, i) => `30000000000000000${i}`);
    const h = harness({ handlers: [...ids.map(() => () => json({}, 403)), ok] });
    for (const id of ids) {
      await rejects(h.client.request("GET", `/channels/${id}/messages`));
      h.clock.now += 20_000;
    }
    await h.client.request("GET", "/users/@me");
    expect(h.calls).toHaveLength(BREAKER_THRESHOLD + 1);
  });
});

describe("abort", () => {
  it("rejects without fetching when already aborted", async () => {
    const h = harness({ handlers: [ok] });
    const ac = new AbortController();
    ac.abort();
    await expect(h.client.request("GET", "/users/@me", { signal: ac.signal })).rejects.toThrow(/abort/i);
    expect(h.calls).toHaveLength(0);
  });

  it("passes the signal to fetch and frees the queue", async () => {
    const ac = new AbortController();
    const h = harness({
      handlers: [
        ({ init }) =>
          new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
        ok,
      ],
    });
    const p = h.client.request("GET", "/users/@me", { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await expect(p).rejects.toThrow(/abort/i);
    expect(await h.client.request("GET", "/users/@me")).toEqual({ ok: true });
  });

  it("leaves the queue at once when aborted while waiting, without breaking serialization", async () => {
    let release!: () => void;
    const h = harness({
      handlers: [() => new Promise<Response>((r) => (release = () => r(json(1)))), () => json(3)],
    });
    const first = h.client.request("GET", "/users/@me");
    const ac = new AbortController();
    const second = h.client.request("GET", "/users/@me", { signal: ac.signal });
    const third = h.client.request("GET", "/users/@me");
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await expect(second).rejects.toThrow(/abort/i);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.calls).toHaveLength(1);
    release();
    expect(await first).toBe(1);
    expect(await third).toBe(3);
  });

  it("aborts a rate-limit wait", async () => {
    const ac = new AbortController();
    const h = harness({
      handlers: [() => json({ retry_after: 10 }, 429)],
      deps: {
        sleep: (ms, signal) =>
          ms === 50 ? Promise.resolve() : new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason))),
      },
    });
    const p = h.client.request("GET", "/users/@me", { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await expect(p).rejects.toThrow(/abort/i);
  });
});

describe("headers", () => {
  it("sends captured headers plus fetch metadata, token and a rewritten X-Super-Properties", async () => {
    const h = harness({ handlers: [ok] });
    h.store.channels.set(C, { id: C, type: 0, name: "dev", guildId: G });
    await h.client.request("GET", `/channels/${C}/messages`);
    const sent = h.calls[0]!.headers;
    expect(sent).toMatchObject({
      authorization: "tok-1",
      "user-agent": "Mozilla/5.0 Test",
      "accept-language": "en-US",
      "x-discord-locale": "en-US",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
      priority: "u=1, i",
      referer: `https://discord.com/channels/${G}/${C}`,
    });
    const props = JSON.parse(Buffer.from(sent["x-super-properties"]!, "base64").toString());
    expect(Object.keys(props)).toEqual(Object.keys(CAPTURED_PROPS));
    expect(props).toMatchObject({
      os: "Mac OS X",
      client_app_state: "focused",
      client_build_number: 700000,
      client_launch_id: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001",
      client_heartbeat_session_id: "aaaaaaaa-aaaa-4aaa-8aaa-000000000002",
    });
    expect(props.launch_signature).not.toBe(CAPTURED_PROPS.launch_signature);
  });

  it("keeps launch IDs stable within one client", async () => {
    const h = harness({ handlers: [ok, ok] });
    await h.client.request("GET", "/users/@me");
    await h.client.request("GET", "/users/@me");
    expect(h.calls[0]!.headers["x-super-properties"]).toBe(h.calls[1]!.headers["x-super-properties"]);
  });

  it.each([
    [`/channels/${C}/messages`, {}, `https://discord.com/channels/@me/${C}`],
    [`/guilds/${G}/messages/search`, {}, `https://discord.com/channels/${G}`],
    ["/users/@me/mentions", {}, "https://discord.com/channels/@me"],
    [`/channels/${C}/messages`, { guildId: G }, `https://discord.com/channels/${G}/${C}`],
  ])("referer for %s %j", async (path, opts, expected) => {
    const h = harness({ handlers: [ok] });
    await h.client.request("GET", path, opts);
    expect(h.calls[0]!.headers.referer).toBe(expected);
  });

  it("uses DM referer for a known DM channel", async () => {
    const h = harness({ handlers: [ok] });
    h.store.channels.set(C, { id: C, type: 1, name: null, guildId: null, recipientIds: [] });
    await h.client.request("GET", `/channels/${C}/messages`, { guildId: G });
    expect(h.calls[0]!.headers.referer).toBe(`https://discord.com/channels/@me/${C}`);
  });

  it("prefers DISCORD_TOKEN over the token file", async () => {
    const h = harness({ handlers: [ok], env: { DISCORD_TOKEN: "env-token" } });
    await h.client.request("GET", "/users/@me");
    expect(h.calls[0]!.headers.authorization).toBe("env-token");
  });

  it("never logs the token", async () => {
    const h = harness({ handlers: [() => json({ retry_after: 1 }, 429), () => json({}, 401)] });
    await rejects(h.client.request("GET", "/users/@me"));
    expect(h.logs.join("\n")).not.toContain("tok-1");
  });

  it("reports a missing token as a config error without calling Discord", async () => {
    const h = harness({ dir: configDir({ buildCache: { build_number: 1, fetched_at: NOW } }) });
    const err = await rejects(h.client.request("GET", "/users/@me"));
    expect(err.code).toBe("config");
    expect(err.message).toMatch(/token/);
    expect(h.calls).toHaveLength(0);
  });
});

describe("build number", () => {
  const login = (html: string, status = 200): Handler => ({ url }) => {
    expect(url).toBe("https://discord.com/login");
    return new Response(html, { status });
  };
  const build = (h: ReturnType<typeof harness>, i: number) =>
    JSON.parse(Buffer.from(h.calls[i]!.headers["x-super-properties"]!, "base64").toString()).client_build_number;

  it("fetches /login once, caches it, and uses it", async () => {
    const dir = configDir({ token: "t" });
    const h = harness({ dir, handlers: [login('window.GLOBAL_ENV = {"BUILD_NUMBER": "690001"}'), ok, ok] });
    await h.client.request("GET", "/users/@me");
    await h.client.request("GET", "/users/@me");
    expect(h.calls.map((c) => c.url)).toEqual([
      "https://discord.com/login",
      "https://discord.com/api/v9/users/@me",
      "https://discord.com/api/v9/users/@me",
    ]);
    expect(h.calls[0]!.headers.authorization).toBeUndefined();
    expect(build(h, 1)).toBe(690001);
    expect(JSON.parse(readFileSync(join(dir, "build-cache.json"), "utf8"))).toEqual({ build_number: 690001, fetched_at: NOW });
  });

  it("refetches when the cache is older than 24 h", async () => {
    const dir = configDir({ token: "t", buildCache: { build_number: 1, fetched_at: NOW - 25 * 3_600_000 } });
    const h = harness({ dir, handlers: [login('"BUILD_NUMBER":"690002"'), ok] });
    await h.client.request("GET", "/users/@me");
    expect(build(h, 1)).toBe(690002);
  });

  it.each([
    ["no match", login("<html>Just a moment...</html>")],
    ["HTTP error", login('"BUILD_NUMBER":"1"', 403)],
    ["network error", () => Promise.reject(new TypeError("fetch failed"))],
  ])("falls back to the captured value on %s and warns", async (_, handler) => {
    const h = harness({ dir: configDir({ token: "t" }), handlers: [handler as Handler, ok] });
    await h.client.request("GET", "/users/@me");
    expect(build(h, 1)).toBe(CAPTURED_PROPS.client_build_number);
    expect(h.logs.some((l) => l.includes("captured client_build_number 686755"))).toBe(true);
  });

  it("warns when headers.json is older than 60 days", async () => {
    const h = harness({
      dir: configDir({ token: "t", capturedAt: "2026-09-01", buildCache: { build_number: 1, fetched_at: NOW } }),
      handlers: [ok],
    });
    await h.client.request("GET", "/users/@me");
    expect(h.logs.some((l) => /captured 95 days ago/.test(l))).toBe(true);
  });
});

describe("guild denylist", () => {
  const env = { DISCORD_GUILD_DENYLIST: ` ${G} ,999999999999999999` };

  it("refuses guild routes and channels of denied guilds without calling", async () => {
    const h = harness({ env, handlers: [ok] });
    h.store.channels.set(C, { id: C, type: 0, name: "x", guildId: G });
    expect((await rejects(h.client.request("GET", `/guilds/${G}/messages/search`))).code).toBe("guild_denied");
    expect((await rejects(h.client.request("GET", `/channels/${C}/messages`))).code).toBe("guild_denied");
    expect((await rejects(h.client.request("GET", "/users/@me/mentions", { query: { guild_id: G } }))).code).toBe("guild_denied");
    h.store.channels.set(C2, { id: C2, type: 11, name: "t", guildId: undefined });
    expect((await rejects(h.client.request("GET", `/channels/${C2}/messages`, { guildId: G }))).code).toBe("guild_denied");
    expect(h.calls).toHaveLength(0);
    expect(h.client.isGuildDenied(G)).toBe(true);
    await h.client.request("GET", `/channels/${C2}/messages`);
    expect(h.calls).toHaveLength(1);
  });
});
