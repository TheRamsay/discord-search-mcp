import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type ClientDeps } from "../src/client.ts";
import { createEntityStore } from "../src/cache.ts";

export const NOW = Date.parse("2026-12-05T12:00:00Z");

export const CAPTURED_PROPS = {
  os: "Mac OS X",
  browser: "Chrome",
  client_build_number: 686755,
  client_event_source: null,
  client_launch_id: "11111111-1111-4111-8111-111111111111",
  launch_signature: "22222222-2222-4222-8222-222222222222",
  client_heartbeat_session_id: "33333333-3333-4333-8333-333333333333",
  client_app_state: "focused",
};

export function b64(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64");
}

export function configDir(opts: { token?: string; capturedAt?: string; buildCache?: unknown } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "dsm-test-"));
  if (opts.token !== undefined) writeFileSync(join(dir, "token"), opts.token);
  writeFileSync(
    join(dir, "headers.json"),
    JSON.stringify({
      captured_at: opts.capturedAt ?? "2026-12-01",
      api_version: "v9",
      headers: {
        "user-agent": "Mozilla/5.0 Test",
        "accept-language": "en-US",
        "x-discord-locale": "en-US",
        "x-super-properties": b64(CAPTURED_PROPS),
      },
    }),
  );
  if (opts.buildCache !== undefined) writeFileSync(join(dir, "build-cache.json"), JSON.stringify(opts.buildCache));
  return dir;
}

export interface Call {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
}

export type Handler = (call: Call) => Response | Promise<Response>;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** Client with a fake fetch answering from `handlers` in order, and a virtual clock advanced by sleep. */
export function harness(opts: {
  handlers?: Handler[];
  dir?: string;
  env?: Record<string, string>;
  deps?: Partial<ClientDeps>;
} = {}) {
  const dir = opts.dir ?? configDir({ token: "tok-1", buildCache: { build_number: 700000, fetched_at: NOW } });
  const handlers = [...(opts.handlers ?? [])];
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  const clock = { now: NOW };
  const store = createEntityStore();
  let n = 0;
  const client = createClient({
    env: { DISCORD_MCP_CONFIG_DIR: dir, ...opts.env },
    entities: store,
    now: () => clock.now,
    sleep: async (ms, signal) => {
      signal?.throwIfAborted();
      sleeps.push(ms);
      clock.now += ms;
    },
    random: () => 0,
    randomUUID: () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++n).padStart(12, "0")}`,
    log: (m) => logs.push(m),
    fetch: async (url, init) => {
      const call = { url, init, headers: { ...(init.headers as Record<string, string>) } };
      calls.push(call);
      const h = handlers.shift();
      if (!h) throw new Error(`unexpected fetch ${url}`);
      return h(call);
    },
    ...opts.deps,
  });
  /** Sleeps other than the per-request jitter (random() = 0 makes jitter exactly 50 ms). */
  const waits = () => sleeps.filter((ms) => ms !== 50);
  return { client, calls, sleeps, waits, logs, clock, store, dir };
}
