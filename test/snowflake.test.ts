import { describe, expect, it } from "vitest";
import { boundToSnowflake, dateToSnowflake, isSnowflake, parseDateInput, snowflakeToDate } from "../src/discord/snowflake.ts";

describe("snowflake", () => {
  it("decodes a known snowflake", () => {
    // Discord docs example: 175928847299117063 → 2016-04-30T11:18:25.796Z
    expect(snowflakeToDate("175928847299117063").toISOString()).toBe("2016-04-30T11:18:25.796Z");
  });

  it("round-trips date → snowflake → date", () => {
    const d = new Date("2026-03-01T13:02:00.123Z");
    const id = dateToSnowflake(d);
    expect(typeof id).toBe("string");
    expect(snowflakeToDate(id).getTime()).toBe(d.getTime());
  });

  it("keeps precision beyond 2^53", () => {
    const id = dateToSnowflake(new Date("2030-01-01T00:00:00Z"));
    expect(BigInt(id) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(id).toMatch(/^\d+$/);
  });

  it("rejects dates before the Discord epoch", () => {
    expect(() => dateToSnowflake(new Date("2014-12-31T00:00:00Z"))).toThrow(/epoch/);
  });

  it("recognises snowflake strings", () => {
    expect(isSnowflake("175928847299117063")).toBe(true);
    expect(isSnowflake("2024")).toBe(false);
    expect(isSnowflake("12a")).toBe(false);
  });
});

describe("parseDateInput", () => {
  it("date-only is local midnight (winter, CET)", () => {
    expect(parseDateInput("2026-01-15", "Europe/Prague").toISOString()).toBe("2026-01-14T23:00:00.000Z");
  });

  it("date-only is local midnight (summer, CEST)", () => {
    expect(parseDateInput("2026-07-15", "Europe/Prague").toISOString()).toBe("2026-07-14T22:00:00.000Z");
  });

  it("handles the DST switch day", () => {
    // 2026-03-29 02:00 CET → 03:00 CEST; midnight is still CET
    expect(parseDateInput("2026-03-29", "Europe/Prague").toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(parseDateInput("2026-03-29 12:00", "Europe/Prague").toISOString()).toBe("2026-03-29T10:00:00.000Z");
  });

  it("local datetime with T and seconds", () => {
    expect(parseDateInput("2026-01-15T08:30:15", "UTC").toISOString()).toBe("2026-01-15T08:30:15.000Z");
  });

  it("explicit offsets are taken as-is", () => {
    expect(parseDateInput("2026-01-15T08:30:00+02:00", "Europe/Prague").toISOString()).toBe("2026-01-15T06:30:00.000Z");
    expect(parseDateInput("2026-01-15T08:30:00Z", "Europe/Prague").toISOString()).toBe("2026-01-15T08:30:00.000Z");
  });

  it("rejects garbage and impossible dates with a hint", () => {
    expect(() => parseDateInput("yesterday", "UTC")).toThrow(/YYYY-MM-DD/);
    expect(() => parseDateInput("2026-02-30", "UTC")).toThrow(/invalid date/);
  });
});

describe("boundToSnowflake", () => {
  it("passes IDs through and converts dates", () => {
    expect(boundToSnowflake("175928847299117063", "UTC")).toBe("175928847299117063");
    expect(snowflakeToDate(boundToSnowflake("2026-01-15", "UTC")).toISOString()).toBe("2026-01-15T00:00:00.000Z");
  });
});
