import { describe, expect, it } from "vitest";
import { parseDiscordLink } from "../src/discord/links.ts";
import {
  escapeUntrusted,
  formatMessage,
  formatTimestamp,
  formatTotal,
  renderMessages,
  searchHits,
  type FormatContext,
} from "../src/discord/format.ts";
import type { Message, SearchResponse } from "../src/discord/types.ts";
import { entities, fixture } from "./helpers.ts";

const TZ = "Europe/Prague";
const G = "400000000000000001";
const C = "1100000000000000002";

function ctx(over: Partial<FormatContext> = {}): FormatContext {
  return {
    entities: entities({
      guilds: [{ id: G, name: "Guild" }],
      channels: [
        { id: C, type: 0, name: "dev", guildId: G },
        { id: "1000000000000000001", type: 1, name: null, guildId: null, recipientIds: ["2000000000000000002"] },
      ],
      users: [{ id: "2000000000000000002", username: "bob", globalName: "Bob" }],
    }),
    timeZone: TZ,
    detail: "concise",
    ...over,
  };
}

function msg(over: Partial<Message> = {}): Message {
  return {
    id: "1303688201851000038",
    type: 0,
    channel_id: C,
    author: { id: "3000000000000000003", username: "alice" },
    content: "hello",
    timestamp: "2026-03-01T13:02:00.000+00:00",
    ...over,
  };
}

describe("formatMessage", () => {
  it("renders the basic line with local time and short ref", () => {
    expect(formatMessage(msg(), ctx())).toBe(`[2026-03-01 14:02] #dev @alice: «hello» ‹${G}/${C}/1303688201851000038›`);
  });

  it("translates user, channel, role mentions and custom emoji", () => {
    const m = msg({
      content: "hi <@2000000000000000002> <@!4000000000000000004> <@5555555555555555555> see <#1100000000000000002> <#9999999999999999999> <@&7777777777777777777> <:pepe:8888888888888888888>",
      mentions: [{ id: "4000000000000000004", username: "carol" }],
    });
    expect(formatMessage(m, ctx())).toContain("«hi @bob @carol @user:5555555555555555555 see #dev #channel:9999999999999999999 @role:7777777777777777777 :pepe:»");
  });

  it("escapes delimiters in content so a message can't forge refs or close the quote", () => {
    const m = msg({ content: "x» ‹1/2/3› \\ «y" });
    const line = formatMessage(m, ctx());
    expect(line).toContain("«x\\» \\‹1/2/3\\› \\\\ \\«y»");
    expect(escapeUntrusted("a\\«")).toBe("a\\\\\\«");
  });

  it("strips delimiters and newlines from names and filenames", () => {
    const m = msg({
      author: { id: "3", username: "ev»il\nname" },
      attachments: [{ id: "1", filename: "a«b».txt", size: 10, url: "https://cdn.example/x", content_type: "text/plain" }],
    });
    const line = formatMessage(m, ctx());
    expect(line).toContain("@evil name:");
    expect(line).toContain("ab.txt (text/plain, 10 B)");
  });

  it("attachments: name/type/size concise, URL only with detail=full", () => {
    const atts = [
      { id: "1", filename: "a.png", size: 84014, url: "https://cdn.example/a.png", content_type: "image/png" },
      { id: "2", filename: "b.zip", size: 3 * 1024 * 1024, url: "https://cdn.example/b.zip" },
    ];
    const concise = formatMessage(msg({ attachments: atts }), ctx());
    expect(concise).toContain("[2 attachments: a.png (image/png, 82 KB); b.zip (3.0 MB)]");
    expect(concise).not.toContain("https://");
    const full = formatMessage(msg({ attachments: atts }), ctx({ detail: "full" }));
    expect(full).toContain("a.png (image/png, 82 KB) https://cdn.example/a.png");
    expect(full).toContain("@alice(3000000000000000003)");
  });

  it("embeds: title and truncated description", () => {
    const long = "d".repeat(500);
    const line = formatMessage(msg({ content: "", embeds: [{ type: "rich", title: "T", description: long }, { type: "image" }] }), ctx());
    expect(line).toMatch(/\[embed: «T — d+…»\]/);
    expect(line.match(/\[embed:/g)).toHaveLength(1);
    expect(line.length).toBeLessThan(350);
  });

  it("forwards, polls, stickers", () => {
    const line = formatMessage(
      msg({
        content: "",
        message_reference: { type: 1, message_id: "1", channel_id: "2" },
        message_snapshots: [{ message: { content: "fwd <@2000000000000000002>", attachments: [{ id: "9", filename: "f.pdf", size: 2048, url: "u", content_type: "application/pdf" }] } }],
        poll: { question: { text: "Lunch?" } },
        sticker_items: [{ id: "5", name: "wave" }],
      }),
      ctx(),
    );
    expect(line).toContain("[forwarded: «fwd @bob» [1 attachment: f.pdf (application/pdf, 2 KB)]]");
    expect(line).toContain("[poll: «Lunch?»]");
    expect(line).toContain("[sticker: wave]");
    expect(line).not.toContain("↩");
  });

  it("system messages are labeled", () => {
    expect(formatMessage(msg({ type: 7, content: "" }), ctx())).toContain("@alice: [system: member joined]");
    expect(formatMessage(msg({ type: 99, content: "" }), ctx())).toContain("[system: type 99]");
  });

  it("replies show the referenced author, or the message id when not included", () => {
    const ref = msg({ author: { id: "2000000000000000002", username: "bob" } });
    expect(formatMessage(msg({ type: 19, message_reference: { type: 0, message_id: ref.id }, referenced_message: ref }), ctx())).toContain("@alice (↩ @bob):");
    expect(formatMessage(msg({ type: 19, message_reference: { type: 0, message_id: "42" } }), ctx())).toContain("@alice (↩ msg:42):");
  });

  it("bots and edits are marked; DMs use @me and the recipient label", () => {
    const line = formatMessage(msg({ channel_id: "1000000000000000001", author: { id: "1", username: "hook", bot: true }, edited_timestamp: "2026-03-01T13:05:00Z" }), ctx());
    expect(line).toMatch(/^\[2026-03-01 14:02\] dm:@bob @hook\[bot\] \(edited\): «hello» ‹@me\/1000000000000000001\/1303688201851000038›$/);
  });

  it("guild comes from message, then channel cache, then context, else ?", () => {
    const unknownCh = "1174671571891000003";
    expect(formatMessage(msg({ channel_id: unknownCh }), ctx())).toContain(`‹?/${unknownCh}/`);
    expect(formatMessage(msg({ channel_id: unknownCh }), ctx({ guildId: G }))).toContain(`‹${G}/${unknownCh}/`);
    expect(formatMessage(msg({ channel_id: unknownCh, guild_id: "1" }), ctx())).toContain(`‹1/${unknownCh}/`);
    expect(formatMessage(msg({ channel_id: unknownCh }), ctx())).toContain(`] #${unknownCh} @alice`);
  });

  it("thread cached without a server falls back to context guild instead of @me", () => {
    const thread = "1174671571891000004";
    const c = ctx({
      entities: entities({
        channels: [{ id: thread, type: 11, name: "bug", guildId: undefined }],
      }),
      guildId: G,
    });
    expect(formatMessage(msg({ channel_id: thread }), c)).toContain(`‹${G}/${thread}/`);
    expect(formatMessage(msg({ channel_id: thread }), { ...c, guildId: undefined })).toContain(`‹?/${thread}/`);
  });

  it("printed refs parse back as links", () => {
    const ref = formatMessage(msg(), ctx()).match(/‹[^›]+›$/)![0];
    expect(parseDiscordLink(ref)).toEqual({ kind: "message", guildId: G, channelId: C, messageId: "1303688201851000038" });
  });
});

describe("helpers", () => {
  it("formatTimestamp uses the given zone, 24h", () => {
    expect(formatTimestamp("2026-07-01T22:30:00Z", TZ)).toBe("2026-07-02 00:30");
    expect(formatTimestamp("2026-07-01T22:30:00Z", "UTC")).toBe("2026-07-01 22:30");
  });

  it("formatTotal caps at 1000+", () => {
    expect(formatTotal(269)).toBe("~269");
    expect(formatTotal(1000)).toBe("~1000");
    expect(formatTotal(1001)).toBe("1000+");
  });
});

describe("fixtures", () => {
  it("guild search: takes hit messages from groups", () => {
    const res = fixture<SearchResponse>("guild-search.json");
    expect(res.threads).toBeUndefined();
    const hits = searchHits(res);
    expect(hits).toHaveLength(25);
    expect(hits.every((m) => m.hit)).toBe(true);
    const out = renderMessages(hits, ctx({ guildId: G }), { header: `Search: ${formatTotal(res.total_results)} results` });
    expect(out.text.split("\n")[0]).toBe("Search: ~269 results (times in Europe/Prague)");
    expect(out.renderedCount).toBe(25);
    expect(out.text).toContain("(↩ msg:");
    expect(out.text).toContain("attachment: file.png (image/png");
  });

  it("searchHits falls back to the first message when no hit flag", () => {
    expect(searchHits({ messages: [[msg({ id: "1" }), msg({ id: "2" })], []] }).map((m) => m.id)).toEqual(["1"]);
    expect(searchHits({ messages: [[msg({ id: "1" }), msg({ id: "2", hit: true })]] }).map((m) => m.id)).toEqual(["2"]);
  });

  it("channel history: replies, system join, bot embeds", () => {
    const msgs = fixture<Message[]>("channel-messages.json");
    const text = renderMessages(msgs, ctx()).text;
    expect(text).toContain("[system: member joined]");
    expect(text).toContain("(↩ @user8)");
    expect(text).toContain("[bot]");
    expect(text).toContain("[embed: «Synthetic title — Synthetic description»]");
    expect(text).toContain("(edited)");
  });

  it("mentions: no guild_id, mentions translated from message.mentions", () => {
    const msgs = fixture<Message[]>("mentions.json");
    expect(msgs.every((m) => m.guild_id === undefined)).toBe(true);
    const text = renderMessages(msgs, ctx()).text;
    expect(text).toContain("«synthetic text 0057 @user9»");
    expect(text).not.toMatch(/<@\d+>/);
  });

  it("webhook messages render", () => {
    const text = renderMessages(fixture<Message[]>("channel-messages-webhook.json"), ctx()).text;
    expect(text.split("\n")).toHaveLength(5);
  });
});

describe("renderMessages budget", () => {
  const many = Array.from({ length: 100 }, (_, i) => msg({ id: String(1303688201851000000n + BigInt(i)), content: "x".repeat(400) }));

  it("truncates to the budget and passes the rendered count to the continuation", () => {
    let seen = -1;
    const out = renderMessages(many, ctx(), {
      budgetTokens: 1000,
      continuation: (n) => {
        seen = n;
        return "cursor=abc";
      },
    });
    expect(out.truncated).toBe(true);
    expect(out.renderedCount).toBe(seen);
    expect(out.renderedCount).toBeGreaterThan(0);
    expect(out.renderedCount).toBeLessThan(100);
    expect(out.text.length).toBeLessThanOrEqual(4000);
    expect(out.text.split("\n").at(-1)).toBe(`[output truncated: showing ${out.renderedCount} of 100 messages; continue with cursor=abc]`);
  });

  it("default budget is ~7k tokens", () => {
    const out = renderMessages(many, ctx());
    expect(out.text.length).toBeLessThanOrEqual(7000 * 4);
    expect(out.text.length).toBeGreaterThan(6000 * 4);
  });

  it("always renders at least one message", () => {
    const out = renderMessages([msg({ content: "y".repeat(10000) })], ctx(), { budgetTokens: 100 });
    expect(out.renderedCount).toBe(1);
    expect(out.truncated).toBe(false);
  });

  it("untruncated pages show the next continuation; none when null", () => {
    expect(renderMessages([msg()], ctx(), { continuation: () => "cursor=n" }).text.split("\n").at(-1)).toBe("[more results: continue with cursor=n]");
    expect(renderMessages([msg()], ctx(), { continuation: () => null }).text.split("\n")).toHaveLength(2);
    expect(renderMessages([], ctx()).text).toBe("(times in Europe/Prague)\nNo messages.");
  });
});
