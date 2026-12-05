// Config files and X-Super-Properties preparation. Nothing here runs at import time.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;
export type Log = (message: string) => void;
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const logToStderr: Log = (message) => process.stderr.write(`[discord-search-mcp] ${message}\n`);

export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface Config {
  dir: string;
  envToken: string | undefined;
  guildDenylist: ReadonlySet<string>;
}

export function readConfig(env: Env): Config {
  return {
    dir: env.DISCORD_MCP_CONFIG_DIR || join(homedir(), ".config", "discord-search-mcp"),
    envToken: env.DISCORD_TOKEN?.trim() || undefined,
    guildDenylist: new Set(
      (env.DISCORD_GUILD_DENYLIST ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  };
}

export async function readToken(cfg: Config): Promise<string> {
  if (cfg.envToken) return cfg.envToken;
  const path = join(cfg.dir, "token");
  let token: string;
  try {
    token = (await readFile(path, "utf8")).trim();
  } catch {
    throw new ConfigError(`no Discord token: put it in ${path} (mode 0600) or set DISCORD_TOKEN`);
  }
  if (!token) throw new ConfigError(`${path} is empty; paste your Discord token into it`);
  return token;
}

export interface CapturedHeaders {
  capturedAt: string;
  headers: Record<string, string>;
}

export async function readCapturedHeaders(dir: string): Promise<CapturedHeaders> {
  const path = join(dir, "headers.json");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new ConfigError(`cannot read ${path}; capture the browser headers again (see README)`);
  }
  const r = raw as { captured_at?: unknown; headers?: unknown };
  const headers = r.headers as Record<string, unknown> | undefined;
  if (typeof r.captured_at !== "string" || !headers || typeof headers !== "object") {
    throw new ConfigError(`${path} must look like {"captured_at": "YYYY-MM-DD", "headers": {…}}`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (typeof v === "string") out[k.toLowerCase()] = v;
  if (!out["x-super-properties"]) throw new ConfigError(`${path} has no x-super-properties header; capture it again`);
  return { capturedAt: r.captured_at, headers: out };
}

export const HEADERS_MAX_AGE_DAYS = 60;

export function headersAgeDays(capturedAt: string, nowMs: number): number {
  return (nowMs - Date.parse(capturedAt)) / 86_400_000;
}

const BUILD_NUMBER = /"BUILD_NUMBER":\s*"(\d+)"/;

export function parseBuildNumber(html: string): number | null {
  const m = BUILD_NUMBER.exec(html);
  return m ? Number(m[1]) : null;
}

export const BUILD_CACHE_TTL_MS = 24 * 3_600_000;

interface BuildCache {
  build_number: number;
  fetched_at: number;
}

/**
 * Current client_build_number from https://discord.com/login, cached 24 h in build-cache.json.
 * Falls back to `captured` (never a made-up number) when the page can't be fetched or parsed.
 */
export async function resolveBuildNumber(args: {
  dir: string;
  captured: number;
  fetch: FetchLike;
  nowMs: number;
  headers: Record<string, string>;
  log: Log;
  signal?: AbortSignal | undefined;
}): Promise<number> {
  const path = join(args.dir, "build-cache.json");
  try {
    const cache = JSON.parse(await readFile(path, "utf8")) as BuildCache;
    if (Number.isSafeInteger(cache.build_number) && args.nowMs - cache.fetched_at < BUILD_CACHE_TTL_MS) {
      return cache.build_number;
    }
  } catch {
    // missing or corrupt cache: fetch below
  }
  let build: number | null = null;
  try {
    const res = await args.fetch("https://discord.com/login", { headers: args.headers, signal: args.signal ?? null });
    build = res.ok ? parseBuildNumber(await res.text()) : null;
  } catch (err) {
    if (args.signal?.aborted) throw err;
  }
  if (build === null) {
    args.log(`could not read BUILD_NUMBER from https://discord.com/login; using captured client_build_number ${args.captured}`);
    return args.captured;
  }
  try {
    await mkdir(args.dir, { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify({ build_number: build, fetched_at: args.nowMs } satisfies BuildCache), { mode: 0o600 });
  } catch {
    args.log(`could not write ${path}`);
  }
  return build;
}

// Bits discord.py-self forces to 0 in launch_signature (discord/tracking.py, generate_launch_signature).
// A captured web-client value had all of them 0 as well.
const LAUNCH_SIGNATURE_MASK = 0b00000000100000000001000000010000000010000001000000001000000000000010000010000001000000000100000000000001000000000000100000000000n;

/** Derives a launch_signature from a random UUID, as discord.py-self does. */
export function launchSignatureFrom(uuid: string): string {
  const value = BigInt(`0x${uuid.replaceAll("-", "")}`) & ~LAUNCH_SIGNATURE_MASK;
  const hex = value.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface SuperPropertiesPatch {
  client_build_number: number;
  client_launch_id: string;
  client_heartbeat_session_id: string;
  launch_signature: string;
}

export function decodeSuperProperties(b64: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as Record<string, unknown>;
}

/** Replaces per-launch fields in base64 X-Super-Properties, keeping every other field and the key order. */
export function rewriteSuperProperties(b64: string, patch: SuperPropertiesPatch): string {
  return Buffer.from(JSON.stringify({ ...decodeSuperProperties(b64), ...patch }), "utf8").toString("base64");
}

/**
 * Headers.json headers with X-Super-Properties prepared for this process: fresh launch IDs,
 * current build number. Warns when the capture is old.
 */
export async function loadBaseHeaders(args: {
  cfg: Config;
  fetch: FetchLike;
  nowMs: number;
  randomUUID: () => string;
  log: Log;
  signal?: AbortSignal | undefined;
}): Promise<Record<string, string>> {
  const { capturedAt, headers } = await readCapturedHeaders(args.cfg.dir);
  const age = headersAgeDays(capturedAt, args.nowMs);
  if (age > HEADERS_MAX_AGE_DAYS) {
    args.log(`headers.json was captured ${Math.floor(age)} days ago; capture the browser headers again`);
  }
  const sp = headers["x-super-properties"]!;
  let props: Record<string, unknown>;
  try {
    props = decodeSuperProperties(sp);
  } catch {
    throw new ConfigError("x-super-properties in headers.json is not base64 JSON; capture it again");
  }
  const captured = Number(props.client_build_number);
  if (!Number.isSafeInteger(captured)) {
    throw new ConfigError("x-super-properties in headers.json has no client_build_number; capture it again");
  }
  const build = await resolveBuildNumber({
    dir: args.cfg.dir,
    captured,
    fetch: args.fetch,
    nowMs: args.nowMs,
    headers: pick(headers, ["user-agent", "accept-language"]),
    log: args.log,
    signal: args.signal,
  });
  return {
    ...headers,
    "x-super-properties": rewriteSuperProperties(sp, {
      client_build_number: build,
      client_launch_id: args.randomUUID(),
      client_heartbeat_session_id: args.randomUUID(),
      launch_signature: launchSignatureFrom(args.randomUUID()),
    }),
  };
}

function pick(h: Record<string, string>, keys: string[]): Record<string, string> {
  return Object.fromEntries(keys.filter((k) => h[k] !== undefined).map((k) => [k, h[k]!]));
}
