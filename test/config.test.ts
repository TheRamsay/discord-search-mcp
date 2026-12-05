import { describe, expect, it } from "vitest";
import { launchSignatureFrom, parseBuildNumber, readConfig, rewriteSuperProperties } from "../src/config.ts";
import { b64, CAPTURED_PROPS } from "./client-harness.ts";

const MASK = 0b00000000100000000001000000010000000010000001000000001000000000000010000010000001000000000100000000000001000000000000100000000000n;

describe("config", () => {
  it("reads dir, token and denylist from env", () => {
    const cfg = readConfig({ DISCORD_MCP_CONFIG_DIR: "/x", DISCORD_TOKEN: " t ", DISCORD_GUILD_DENYLIST: "1, 2,," });
    expect(cfg).toEqual({ dir: "/x", envToken: "t", guildDenylist: new Set(["1", "2"]) });
    expect(readConfig({}).dir).toMatch(/\.config\/discord-search-mcp$/);
  });

  it("parses BUILD_NUMBER as served by /login", () => {
    expect(parseBuildNumber('{"BUILD_NUMBER":"686755","PROJECT_ENV":"prod"}')).toBe(686755);
    expect(parseBuildNumber('"BUILD_NUMBER": "1"')).toBe(1);
    expect(parseBuildNumber("challenge page")).toBeNull();
  });

  it("launch_signature clears discord.py-self's bits and keeps the UUID shape", () => {
    const sig = launchSignatureFrom("ffffffff-ffff-ffff-ffff-ffffffffffff");
    expect(sig).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const v = BigInt(`0x${sig.replaceAll("-", "")}`);
    expect(v & MASK).toBe(0n);
    expect(v | MASK).toBe((1n << 128n) - 1n);
  });

  it("rewrites only the patched super-properties fields", () => {
    const patch = {
      client_build_number: 1,
      client_launch_id: "l",
      client_heartbeat_session_id: "h",
      launch_signature: "s",
    };
    const out = JSON.parse(Buffer.from(rewriteSuperProperties(b64(CAPTURED_PROPS), patch), "base64").toString());
    expect(out).toEqual({ ...CAPTURED_PROPS, ...patch });
  });
});
