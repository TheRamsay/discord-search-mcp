// Shared plumbing for the tool handlers: dependencies, name lookup with lazy cache filling,
// and mapping errors to actionable text results.

import type { z } from "zod";
import { ingestChannels, ingestGuilds, ingestRelationships, type EntityStore } from "../cache.ts";
import { DiscordError, type DiscordClient } from "../client.ts";
import { logToStderr, type Log } from "../config.ts";
import { DEFAULT_BUDGET_TOKENS, escapeUntrusted } from "../discord/format.ts";
import { resolveChannel, resolveGuild, resolveUser, type Resolved } from "../discord/resolve.ts";
import type { Channel } from "../discord/types.ts";

/** Failure the caller can fix; its message is shown to the agent as-is. */
export class ToolError extends Error {
  override name = "ToolError";
}

export interface Lookup {
  guild(input: string, signal?: AbortSignal): Promise<string>;
  /** `guildId` limits name matching to one server and lets a miss load that server's channels. */
  channel(input: string, opts: { guildId?: string; signal?: AbortSignal }): Promise<string>;
  user(input: string, signal?: AbortSignal): Promise<string>;
  /** GET /users/@me/channels once per process; returns the raw list. */
  loadDms(signal?: AbortSignal): Promise<Channel[]>;
  loadGuildChannels(guildId: string, signal?: AbortSignal): Promise<Channel[]>;
}

export interface ToolDeps {
  client: DiscordClient;
  store: EntityStore;
  lookup: Lookup;
  timeZone: string;
}

export function createToolDeps(client: DiscordClient, store: EntityStore, timeZone: string): ToolDeps {
  return { client, store, lookup: createLookup(client, store), timeZone };
}

function unwrap(r: Resolved): string {
  if (r.ok) return r.id;
  throw new ToolError(r.message);
}

/** Resolves names from the cache; on a miss, fills the cache from the matching list endpoint once and retries. */
export function createLookup(client: DiscordClient, store: EntityStore): Lookup {
  let guilds: Promise<void> | undefined;
  let dms: Promise<Channel[]> | undefined;
  let relationships: Promise<void> | undefined;
  const guildChannels = new Map<string, Promise<Channel[]>>();

  // Keep a successful load; drop a failed one so the next call can retry.
  function once<T>(get: () => Promise<T> | undefined, set: (p: Promise<T> | undefined) => void, load: () => Promise<T>): Promise<T> {
    const existing = get();
    if (existing) return existing;
    const p = load();
    set(p);
    p.catch(() => {
      if (get() === p) set(undefined);
    });
    return p;
  }

  const loadGuilds = (signal?: AbortSignal) =>
    once(
      () => guilds,
      (p) => (guilds = p),
      async () => ingestGuilds(store, await client.request<{ id: string; name: string }[]>("GET", "/users/@me/guilds", { signal })),
    );

  const loadDms = (signal?: AbortSignal) =>
    once(
      () => dms,
      (p) => (dms = p),
      async () => {
        const list = await client.request<Channel[]>("GET", "/users/@me/channels", { signal });
        ingestChannels(store, list);
        return list;
      },
    );

  const loadRelationships = (signal?: AbortSignal) =>
    once(
      () => relationships,
      (p) => (relationships = p),
      async () => ingestRelationships(store, await client.request<{ user?: unknown }[]>("GET", "/users/@me/relationships", { signal })),
    );

  const loadGuildChannels = (guildId: string, signal?: AbortSignal) =>
    once(
      () => guildChannels.get(guildId),
      (p) => (p ? guildChannels.set(guildId, p) : guildChannels.delete(guildId)),
      async () => {
        const list = await client.request<Channel[]>("GET", `/guilds/${guildId}/channels`, { signal });
        ingestChannels(store, list, guildId);
        return list;
      },
    );

  const missed = (r: Resolved) => !r.ok && r.reason === "not_found" && r.candidates.length === 0;

  return {
    async guild(input, signal) {
      let r = resolveGuild(input, store);
      if (missed(r) && !guilds) {
        await loadGuilds(signal);
        r = resolveGuild(input, store);
      }
      return unwrap(r);
    },
    async channel(input, { guildId, signal }) {
      const opts = guildId ? { guildId } : {};
      let r = resolveChannel(input, store, opts);
      if (missed(r)) {
        const wantsDm = input.trim().startsWith("@");
        if (wantsDm && !dms) await loadDms(signal);
        else if (!wantsDm && guildId && !guildChannels.has(guildId)) await loadGuildChannels(guildId, signal);
        else return unwrap(r);
        r = resolveChannel(input, store, opts);
      }
      return unwrap(r);
    },
    async user(input, signal) {
      let r = resolveUser(input, store);
      if (missed(r) && !relationships) {
        await loadRelationships(signal);
        r = resolveUser(input, store);
      }
      if (missed(r) && !dms) {
        await loadDms(signal);
        r = resolveUser(input, store);
      }
      return unwrap(r);
    },
    loadDms,
    loadGuildChannels,
  };
}

export interface ToolDef<S extends z.ZodObject> {
  name: string;
  description: string;
  inputSchema: S;
  /** Returns the result text; throws ToolError / DiscordError for failures the agent should see. */
  handler(args: z.output<S>, deps: ToolDeps, signal?: AbortSignal): Promise<string>;
}

export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

export interface TextResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

/** Runs a handler on already-validated args and turns every failure into an isError text result. */
export async function executeTool<S extends z.ZodObject>(
  tool: ToolDef<S>,
  args: z.output<S>,
  deps: ToolDeps,
  signal?: AbortSignal,
  log: Log = logToStderr,
): Promise<TextResult> {
  try {
    return { content: [{ type: "text", text: await tool.handler(args, deps, signal) }] };
  } catch (err) {
    return { content: [{ type: "text", text: errorText(err, signal, tool.name, log) }], isError: true };
  }
}

function errorText(err: unknown, signal: AbortSignal | undefined, tool: string, log: Log): string {
  if (signal?.aborted) return "request cancelled";
  if (err instanceof DiscordError) return `Discord error (${err.code}): ${err.message}`;
  if (err instanceof ToolError) return err.message;
  // The pure core throws plain Errors with actionable messages (bad date, bad cursor). The stack
  // goes to the log only, never to the agent.
  log(`${tool} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  return err instanceof Error ? err.message : "internal error; see the MCP server log";
}

/** Free-text names (guild, group DM, thread) are untrusted: single line, escaped, inside «…». */
export function untrustedName(name: string): string {
  return `«${escapeUntrusted(name.replace(/\s+/g, " ").trim())}»`;
}

/** Joins lines up to the output budget, then appends a note about what was left out. */
export function joinWithinBudget(header: string, lines: string[], moreHint: string): string {
  const budget = DEFAULT_BUDGET_TOKENS * 4 - 200;
  const out = [header];
  let used = header.length;
  for (const [i, line] of lines.entries()) {
    if (used + line.length + 1 > budget) {
      out.push(`[output truncated: ${lines.length - i} more; ${moreHint}]`);
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) out.push("None.");
  return out.join("\n");
}

export const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, openWorldHint: true } as const;
