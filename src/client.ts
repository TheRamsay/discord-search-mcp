// The only module that talks to Discord. Read-only by construction: every request must match the
// allowlist before any I/O. One serial queue per process, per-bucket rate limits, circuit breaker.

import { randomUUID } from "node:crypto";
import {
  ConfigError,
  loadBaseHeaders,
  logToStderr,
  readConfig,
  readToken,
  type Config,
  type Env,
  type FetchLike,
  type Log,
} from "./config.ts";
import type { Entities } from "./discord/types.ts";

export const API_BASE = "https://discord.com/api/v9";

export type DiscordErrorCode =
  | "route_not_allowed" // programming error: route outside the allowlist
  | "guild_denied" // DISCORD_GUILD_DENYLIST
  | "forbidden" // 403, or a channel/guild that returned 403 earlier
  | "not_found"
  | "token_invalid"
  | "breaker_open"
  | "rate_limited"
  | "search_not_ready"
  | "config"
  | "http";

export class DiscordError extends Error {
  override name = "DiscordError";
  constructor(
    readonly code: DiscordErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

type Method = "GET" | "POST";

const ROUTES: [Method, string][] = [
  ["GET", "/users/@me"],
  ["GET", "/users/@me/guilds"],
  ["GET", "/users/@me/channels"],
  ["GET", "/users/@me/relationships"],
  ["GET", "/users/@me/mentions"],
  ["GET", "/guilds/{id}/channels"],
  ["GET", "/guilds/{id}/messages/search"],
  ["GET", "/channels/{id}/messages"],
  ["GET", "/channels/{id}/messages/search"],
  ["GET", "/channels/{id}/threads/search"],
  ["POST", "/users/@me/messages/search/tabs"],
];

const COMPILED = ROUTES.map(([method, template]) => ({
  method,
  template,
  re: new RegExp(`^${template.replace("{id}", "(\\d{17,20})")}$`),
}));

export interface Route {
  method: Method;
  template: string;
  guildId?: string;
  channelId?: string;
  search: boolean;
}

/** Matches a concrete path (no query string) against the allowlist; throws if it isn't on it. */
export function matchRoute(method: string, path: string): Route {
  for (const r of COMPILED) {
    if (r.method !== method) continue;
    const m = r.re.exec(path);
    if (!m) continue;
    const id = m[1];
    return {
      method: r.method,
      template: r.template,
      ...(id && r.template.startsWith("/guilds/") ? { guildId: id } : {}),
      ...(id && r.template.startsWith("/channels/") ? { channelId: id } : {}),
      search: r.template.includes("/search"),
    };
  }
  throw new DiscordError("route_not_allowed", `${method} ${path} is not on the read-only allowlist`);
}

export type Query = URLSearchParams | Record<string, string | number | boolean | undefined>;

export interface RequestOptions {
  query?: Query;
  /** JSON body; only for the POST search route. */
  body?: unknown;
  signal?: AbortSignal;
  /** Guild context when the path doesn't carry one (used for the referer and the denylist). */
  guildId?: string | null;
}

export interface ClientDeps {
  env?: Env;
  fetch?: FetchLike;
  /** Entity cache, used to find the guild of a channel. */
  entities?: Entities;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  randomUUID?: () => string;
  log?: Log;
}

export interface DiscordClient {
  request<T = unknown>(method: Method, path: string, opts?: RequestOptions): Promise<T>;
  /** True when the guild is in DISCORD_GUILD_DENYLIST. */
  isGuildDenied(guildId: string): boolean;
}

export const JITTER_MIN_MS = 50;
export const JITTER_SPAN_MS = 200;
export const MAX_SEARCH_ATTEMPTS = 5;
export const MAX_429_RETRIES = 3;
export const BREAKER_THRESHOLD = 5;
export const BREAKER_WINDOW_MS = 60_000;

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function rejectOnAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function seconds(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  try {
    const v: unknown = await res.json();
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function createClient(deps: ClientDeps = {}): DiscordClient {
  const env = deps.env ?? process.env;
  const fetchFn: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? abortableSleep;
  const random = deps.random ?? Math.random;
  const uuid = deps.randomUUID ?? randomUUID;
  const log = deps.log ?? logToStderr;

  let cfg: Config | undefined;
  const config = () => (cfg ??= readConfig(env));

  let baseHeaders: Promise<Record<string, string>> | undefined;
  let token: string | undefined;
  let badToken: string | undefined;
  // IDs that returned 403. Kept apart because an old server's default channel has the server's own ID.
  const forbiddenChannels = new Set<string>();
  const forbiddenGuilds = new Set<string>();
  const authFailures: number[] = []; // timestamps of 401/403 responses
  let breakerOpen = false;
  const routeBucket = new Map<string, string>(); // "METHOD path" -> bucket hash
  const buckets = new Map<string, { remaining: number; resetAt: number }>();
  let tail: Promise<unknown> = Promise.resolve();

  function guildOf(route: Route, opts: RequestOptions): string | null | undefined {
    if (route.guildId) return route.guildId;
    if (route.channelId) {
      const ch = deps.entities?.channels.get(route.channelId);
      if (ch && ch.guildId !== undefined) return ch.guildId;
      const g = deps.entities?.channelGuilds?.get(route.channelId);
      if (g) return g;
    }
    if (opts.guildId !== undefined) return opts.guildId;
    const q = opts.query instanceof URLSearchParams ? opts.query.get("guild_id") : opts.query?.guild_id;
    return q === undefined || q === null ? undefined : String(q);
  }

  /** Channel IDs a guild search is filtered to; empty for every other route. */
  function channelFilter(route: Route, query: RequestOptions["query"]): string[] {
    if (!route.guildId || !route.search) return [];
    if (query instanceof URLSearchParams) return [...new Set(query.getAll("channel_id"))];
    return query?.channel_id === undefined ? [] : [String(query.channel_id)];
  }

  function referer(route: Route, guildId: string | null | undefined): string {
    const g = guildId ?? "@me";
    return route.channelId ? `https://discord.com/channels/${g}/${route.channelId}` : `https://discord.com/channels/${g}`;
  }

  function buildUrl(path: string, query: Query | undefined): string {
    const params =
      query instanceof URLSearchParams
        ? query
        : new URLSearchParams(
            Object.entries(query ?? {})
              .filter(([, v]) => v !== undefined)
              .map(([k, v]): [string, string] => [k, String(v)]),
          );
    const qs = params.toString();
    return `${API_BASE}${path}${qs ? `?${qs}` : ""}`;
  }

  async function getToken(): Promise<string> {
    if (token === undefined || token === badToken) token = await readToken(config());
    if (token === badToken) {
      throw new DiscordError(
        "token_invalid",
        "Discord rejected the token (401). Capture a fresh token from the browser into the token file, then retry.",
        401,
      );
    }
    return token;
  }

  function getBaseHeaders(signal: AbortSignal | undefined): Promise<Record<string, string>> {
    if (baseHeaders) return baseHeaders;
    const p = loadBaseHeaders({ cfg: config(), fetch: fetchFn, nowMs: now(), randomUUID: uuid, log, signal });
    baseHeaders = p;
    // Don't keep a failed load (abort, missing file): the next request tries again.
    p.catch(() => {
      if (baseHeaders === p) baseHeaders = undefined;
    });
    return p;
  }

  function recordAuthFailure(): void {
    const t = now();
    authFailures.push(t);
    while (authFailures.length && authFailures[0]! <= t - BREAKER_WINDOW_MS) authFailures.shift();
    if (authFailures.length >= BREAKER_THRESHOLD) {
      breakerOpen = true;
      log(`stopped all Discord requests after ${authFailures.length} 401/403 responses within ${BREAKER_WINDOW_MS / 1000}s`);
    }
  }

  function updateBucket(key: string, res: Response): void {
    const hash = res.headers.get("x-ratelimit-bucket");
    const remaining = seconds(res.headers.get("x-ratelimit-remaining"));
    const resetAfter = seconds(res.headers.get("x-ratelimit-reset-after"));
    if (!hash || remaining === undefined || resetAfter === undefined) return;
    routeBucket.set(key, hash);
    buckets.set(hash, { remaining, resetAt: now() + resetAfter * 1000 });
  }

  async function waitForBucket(key: string, signal: AbortSignal | undefined): Promise<void> {
    const hash = routeBucket.get(key);
    const b = hash ? buckets.get(hash) : undefined;
    if (b && b.remaining <= 0 && b.resetAt > now()) await sleep(b.resetAt - now(), signal);
  }

  async function run(method: Method, path: string, route: Route, opts: RequestOptions): Promise<unknown> {
    const { signal } = opts;
    signal?.throwIfAborted();
    if (breakerOpen) {
      throw new DiscordError(
        "breaker_open",
        "Stopped sending Discord requests after repeated 401/403 responses (protects against an IP ban). " +
          "Check the token and headers.json, then restart the MCP server.",
      );
    }
    const guildId = guildOf(route, opts);
    if (guildId && config().guildDenylist.has(guildId)) {
      throw new DiscordError("guild_denied", `server ${guildId} is excluded by DISCORD_GUILD_DENYLIST`);
    }
    const refuseKnown = (kind: "channel" | "server", id: string) => {
      throw new DiscordError("forbidden", `no access to ${kind} ${id} (Discord returned 403 earlier); pick another one`, 403);
    };
    if (route.guildId && forbiddenGuilds.has(route.guildId)) refuseKnown("server", route.guildId);
    const channels = route.channelId ? [route.channelId] : channelFilter(route, opts.query);
    const knownForbidden = channels.find((id) => forbiddenChannels.has(id));
    if (knownForbidden) refuseKnown("channel", knownForbidden);

    const key = `${method} ${path}`;
    const url = buildUrl(path, opts.query);
    let retried401 = false;
    let retries429 = 0;
    let searchAttempts = 0;

    for (;;) {
      const tok = await getToken();
      const headers: Record<string, string> = {
        ...(await getBaseHeaders(signal)),
        authorization: tok,
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
        priority: "u=1, i",
        referer: referer(route, guildId),
      };
      if (opts.body !== undefined) headers["content-type"] = "application/json";

      await waitForBucket(key, signal);
      await sleep(JITTER_MIN_MS + Math.floor(random() * JITTER_SPAN_MS), signal);

      const res = await fetchFn(url, {
        method,
        headers,
        signal: signal ?? null,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      updateBucket(key, res);

      if (res.status === 200 || res.status === 201) return res.json();

      if (res.status === 202 && route.search) {
        const body = await jsonBody(res);
        if (++searchAttempts >= MAX_SEARCH_ATTEMPTS) {
          throw new DiscordError("search_not_ready", "Discord is still indexing this search; try again in a minute.", 202);
        }
        const wait = seconds(body.retry_after) || 5;
        log(`search index not ready on ${route.template}; retrying in ${wait}s`);
        await sleep(wait * 1000, signal);
        continue;
      }

      if (res.status === 429) {
        const body = await jsonBody(res);
        if (++retries429 > MAX_429_RETRIES) {
          throw new DiscordError("rate_limited", "Discord keeps rate limiting; wait a minute before the next call.", 429);
        }
        const wait = seconds(body.retry_after) ?? seconds(res.headers.get("retry-after")) ?? 1;
        log(`rate limited${body.global ? " (global)" : ""} on ${method} ${route.template}; waiting ${wait}s`);
        await sleep(wait * 1000, signal);
        continue;
      }

      if (res.status === 401) {
        recordAuthFailure();
        badToken = tok;
        if (!retried401 && !breakerOpen) {
          retried401 = true;
          token = undefined;
          continue; // getToken re-reads the file and throws token_invalid if it hasn't changed
        }
        throw new DiscordError(
          "token_invalid",
          "Discord rejected the token (401). Capture a fresh token from the browser into the token file, then retry.",
          401,
        );
      }

      if (res.status === 403) {
        recordAuthFailure();
        // A channel-filtered guild search may 403 because of one channel, so never blame the whole server.
        // With several channels the culprit is unknown: remember none of them.
        if (channels.length === 1) forbiddenChannels.add(channels[0]!);
        else if (!channels.length && route.guildId) forbiddenGuilds.add(route.guildId);
        const orServer = route.guildId ? ` (or server ${route.guildId})` : "";
        throw new DiscordError(
          "forbidden",
          channels.length === 1
            ? `no access to channel ${channels[0]}${orServer} (403); pick another one`
            : channels.length > 1
              ? `no access to one of the requested channels${orServer} (403); pick another one`
              : route.guildId
                ? `no access to server ${route.guildId} (403); pick another one`
                : `Discord refused ${method} ${route.template} (403)`,
          403,
        );
      }

      if (res.status === 404) {
        throw new DiscordError(
          "not_found",
          route.channelId
            ? `channel ${route.channelId} not found; use discord_list(kind=channels, guild=…) or discord_list(kind=dms)`
            : route.guildId
              ? `server ${route.guildId} not found; use discord_list(kind=guilds)`
              : `${method} ${route.template} not found`,
          404,
        );
      }

      const body = await jsonBody(res);
      const detail = typeof body.message === "string" ? `: ${body.message}` : "";
      throw new DiscordError("http", `Discord returned ${res.status} for ${method} ${route.template}${detail}`, res.status);
    }
  }

  return {
    async request<T>(method: Method, path: string, opts: RequestOptions = {}): Promise<T> {
      const route = matchRoute(method, path);
      if (opts.body !== undefined && method !== "POST") {
        throw new DiscordError("route_not_allowed", `${method} ${path} must not have a body`);
      }
      const prev = tail;
      // Wait for earlier requests, but give up the slot at once if aborted while queued.
      const task = Promise.race([prev, rejectOnAbort(opts.signal)]).then(() => run(method, path, route, opts));
      tail = Promise.allSettled([prev, task]);
      try {
        return (await task) as T;
      } catch (err) {
        if (err instanceof ConfigError) throw new DiscordError("config", err.message);
        throw err;
      }
    },
    isGuildDenied: (guildId) => config().guildDenylist.has(guildId),
  };
}
