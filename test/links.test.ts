import { describe, expect, it } from "vitest";
import { parseDiscordLink, shortRef } from "../src/discord/links.ts";

const G = "400000000000000001";
const C = "1100000000000000002";
const M = "1303688201851000038";

describe("parseDiscordLink", () => {
  it.each([
    `https://discord.com/channels/${G}/${C}/${M}`,
    `https://ptb.discord.com/channels/${G}/${C}/${M}`,
    `https://canary.discord.com/channels/${G}/${C}/${M}`,
    `https://discordapp.com/channels/${G}/${C}/${M}`,
    `<https://discord.com/channels/${G}/${C}/${M}>`,
    `  https://discord.com/channels/${G}/${C}/${M}?foo=1  `,
  ])("message link %s", (url) => {
    expect(parseDiscordLink(url)).toEqual({ kind: "message", guildId: G, channelId: C, messageId: M });
  });

  it("channel link", () => {
    expect(parseDiscordLink(`https://discord.com/channels/${G}/${C}`)).toEqual({ kind: "channel", guildId: G, channelId: C });
  });

  it("guild link", () => {
    expect(parseDiscordLink(`https://discord.com/channels/${G}`)).toEqual({ kind: "guild", guildId: G });
  });

  it("DM links use @me", () => {
    expect(parseDiscordLink(`https://discord.com/channels/@me/${C}/${M}`)).toEqual({ kind: "message", guildId: null, channelId: C, messageId: M });
    expect(parseDiscordLink(`https://discord.com/channels/@me/${C}`)).toEqual({ kind: "channel", guildId: null, channelId: C });
    expect(parseDiscordLink("https://discord.com/channels/@me")).toBeNull();
  });

  it("round-trips short refs printed by format", () => {
    expect(parseDiscordLink(shortRef(G, C, M))).toEqual({ kind: "message", guildId: G, channelId: C, messageId: M });
    expect(parseDiscordLink(shortRef(null, C, M))).toEqual({ kind: "message", guildId: null, channelId: C, messageId: M });
    expect(parseDiscordLink(shortRef(undefined, C, M))).toEqual({ kind: "message", guildId: undefined, channelId: C, messageId: M });
    expect(shortRef(undefined, C, M)).toBe(`‹?/${C}/${M}›`);
  });

  it("rejects other hosts and garbage", () => {
    expect(parseDiscordLink(`https://evil.com/channels/${G}/${C}`)).toBeNull();
    expect(parseDiscordLink(`https://discord.com.evil.com/channels/${G}/${C}`)).toBeNull();
    expect(parseDiscordLink("general")).toBeNull();
    expect(parseDiscordLink(G)).toBeNull();
  });
});
