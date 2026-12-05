export const DISCORD_EPOCH = 1420070400000n;

const SNOWFLAKE = /^\d{17,20}$/;

export function isSnowflake(value: string): boolean {
  return SNOWFLAKE.test(value);
}

export function snowflakeToDate(id: string): Date {
  return new Date(Number((BigInt(id) >> 22n) + DISCORD_EPOCH));
}

/** Smallest snowflake whose timestamp is `date`. */
export function dateToSnowflake(date: Date): string {
  const ms = BigInt(date.getTime());
  if (ms < DISCORD_EPOCH) throw new RangeError(`date ${date.toISOString()} is before the Discord epoch (2015-01-01)`);
  return ((ms - DISCORD_EPOCH) << 22n).toString();
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * Parse a user-supplied date. `YYYY-MM-DD` means local midnight in `timeZone`;
 * `YYYY-MM-DD HH:mm[:ss]` (or with `T`) is local time in `timeZone`;
 * anything with an explicit offset or `Z` is taken as-is.
 */
export function parseDateInput(input: string, timeZone: string): Date {
  const s = input.trim();
  const local = DATE_ONLY.exec(s) ?? LOCAL_DATETIME.exec(s);
  if (local) {
    const [, y, mo, d, h = "0", mi = "0", sec = "0"] = local;
    return zonedTimeToUtc(+y!, +mo!, +d!, +h, +mi, +sec, timeZone);
  }
  if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) return new Date(t);
  }
  throw new Error(`invalid date "${input}"; use YYYY-MM-DD, "YYYY-MM-DD HH:mm", an ISO timestamp, or a message ID`);
}

/** `after`/`before` input (date or message ID) → snowflake string. */
export function boundToSnowflake(input: string, timeZone: string): string {
  const s = input.trim();
  return isSnowflake(s) ? s : dateToSnowflake(parseDateInput(s, timeZone));
}

function zonedTimeToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone: string): Date {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  if (Number.isNaN(wall) || new Date(wall).getUTCDate() !== d) throw new Error(`invalid date ${y}-${mo}-${d}`);
  // Two passes settle DST transitions: the offset at the guess may differ from the offset at the result.
  let t = wall - tzOffsetMs(wall, timeZone);
  t = wall - tzOffsetMs(t, timeZone);
  return new Date(t);
}

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

/** Offset of `timeZone` from UTC at instant `t`, in ms (positive east of UTC). */
function tzOffsetMs(t: number, timeZone: string): number {
  let fmt = offsetFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    offsetFormatters.set(timeZone, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(t).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return asUtc - Math.floor(t / 1000) * 1000;
}
