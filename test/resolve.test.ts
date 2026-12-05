import { describe, expect, it } from "vitest";
import { resolveChannel, resolveGuild, resolveUser } from "../src/discord/resolve.ts";
import { entities } from "./helpers.ts";

const G1 = "400000000000000001";
const G2 = "591341359061000053";
const E = entities({
  guilds: [
    { id: G1, name: "Work" },
    { id: G2, name: "Gaming" },
    { id: "777777777777777777", name: "work" },
  ],
  channels: [
    { id: "111111111111111111", type: 0, name: "general", guildId: G1 },
    { id: "222222222222222222", type: 0, name: "general", guildId: G2 },
    { id: "333333333333333333", type: 0, name: "dev-backend", guildId: G1 },
    { id: "444444444444444444", type: 1, name: null, guildId: null, recipientIds: ["900000000000000001"] },
  ],
  users: [
    { id: "900000000000000001", username: "bob", globalName: "Bobby" },
    { id: "900000000000000002", username: "alice", globalName: "Alice" },
    { id: "900000000000000003", username: "alice_2", globalName: "Alice" },
  ],
});

describe("resolveGuild", () => {
  it("ID, link, unique name", () => {
    expect(resolveGuild(G2, E)).toEqual({ ok: true, id: G2 });
    expect(resolveGuild(`https://discord.com/channels/${G2}/222222222222222222`, E)).toEqual({ ok: true, id: G2 });
    expect(resolveGuild("gaming", E)).toEqual({ ok: true, id: G2 });
  });

  it("case-insensitive duplicates are ambiguous with candidates", () => {
    const r = resolveGuild("WORK", E);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("ambiguous");
    expect(r.candidates.map((c) => c.id).sort()).toEqual([G1, "777777777777777777"].sort());
  });

  it("unknown name points to discord_list", () => {
    const r = resolveGuild("nope", E);
    expect(r).toMatchObject({ ok: false, reason: "not_found" });
    if (!r.ok) expect(r.message).toContain("discord_list(kind=guilds)");
  });

  it("DM link is not a guild", () => {
    expect(resolveGuild("https://discord.com/channels/@me/444444444444444444", E)).toMatchObject({ ok: false });
  });
});

describe("resolveChannel", () => {
  it("ID, <#id>, link (message link → channel)", () => {
    expect(resolveChannel("<#111111111111111111>", E)).toEqual({ ok: true, id: "111111111111111111" });
    expect(resolveChannel(`https://discord.com/channels/${G1}/333333333333333333/555555555555555555`, E)).toEqual({ ok: true, id: "333333333333333333" });
    expect(resolveChannel("https://discord.com/channels/@me/444444444444444444", E)).toEqual({ ok: true, id: "444444444444444444" });
  });

  it("same name in two guilds is ambiguous unless scoped", () => {
    const r = resolveChannel("#general", E);
    expect(r).toMatchObject({ ok: false, reason: "ambiguous" });
    if (!r.ok) expect(r.message).toMatch(/#general in Work = 111111111111111111/);
    expect(resolveChannel("general", E, { guildId: G2 })).toEqual({ ok: true, id: "222222222222222222" });
  });

  it("partial names are suggested, not guessed", () => {
    const r = resolveChannel("dev", E, { guildId: G1 });
    expect(r).toMatchObject({ ok: false, reason: "not_found" });
    if (!r.ok) {
      expect(r.candidates).toEqual([{ id: "333333333333333333", label: "#dev-backend in Work" }]);
      expect(r.message).toContain(`discord_list(kind=channels, guild=${G1})`);
    }
  });

  it("DMs by @recipient username or global name", () => {
    expect(resolveChannel("@bob", E)).toEqual({ ok: true, id: "444444444444444444" });
    expect(resolveChannel("@Bobby", E)).toEqual({ ok: true, id: "444444444444444444" });
    expect(resolveChannel("@zed", E)).toMatchObject({ ok: false, message: expect.stringContaining("discord_list(kind=dms)") });
  });
});

describe("resolveUser", () => {
  it("ID, mention, username", () => {
    expect(resolveUser("<@!900000000000000002>", E)).toEqual({ ok: true, id: "900000000000000002" });
    expect(resolveUser("@alice", E)).toEqual({ ok: true, id: "900000000000000002" });
    expect(resolveUser("Bobby", E)).toEqual({ ok: true, id: "900000000000000001" });
  });

  it("username beats a shared display name", () => {
    // "Alice" is both global names, but also alice's username (case-insensitive)
    expect(resolveUser("Alice", E)).toEqual({ ok: true, id: "900000000000000002" });
  });

  it("shared display name without a username match is ambiguous", () => {
    const r = resolveUser("Ally", entities({ users: [
      { id: "900000000000000002", username: "a1", globalName: "Ally" },
      { id: "900000000000000003", username: "a2", globalName: "Ally" },
    ] }));
    expect(r).toMatchObject({ ok: false, reason: "ambiguous" });
    if (!r.ok) expect(r.candidates).toHaveLength(2);
  });

  it("unknown user explains the cache limitation", () => {
    const r = resolveUser("ghost", E);
    expect(r).toMatchObject({ ok: false, reason: "not_found" });
    if (!r.ok) expect(r.message).toMatch(/can't look users up by name/);
  });
});
