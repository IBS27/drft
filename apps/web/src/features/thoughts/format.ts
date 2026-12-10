// Time, the way the collection speaks it: today "9:41", this week "tue",
// earlier "8 jul". All grouping is in the viewer's local timezone.

type Now = number;

const MS_PER_DAY = 86_400_000;
const INV_MS_PER_DAY = 1 / MS_PER_DAY;
const MONTH_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const MONTH_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_LONG = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

// Precomputed local DST transition table (covering 2020..now+2y) so historical
// timestamp offsets resolve in O(1) pure integer comparisons with zero `Date`
// or `Intl.DateTimeFormat` calls on the hot path.
let tzRangeStartMs = 0;
let tzRangeEndMs = 0;
let tzFixedOffsetMs: number | null = null;
let tzTransMs: Float64Array = new Float64Array(0);
let tzTransOffMs: Int32Array = new Int32Array(0);
// 2-slot MRU DST interval cache: covers both current & previous DST seasons
// (~12 months of history) with 0 array scans when rendering multi-month lists.
let lastTzStart = 0;
let lastTzEnd = 0;
let lastTzOff = 0;
let prevTzStart = 0;
let prevTzEnd = 0;
let prevTzOff = 0;
let tzRefOffset = 0;

// Lazy 1,440-entry clock string cache (honors the viewer's exact 12h/24h locale).
const clockCache: (string | undefined)[] = new Array(1440);
let clockFmt = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });

// Direct-indexed day string cache centered around today (±2048 days = ~11 years).
const DAY_CACHE_SPAN = 4096;
const DAY_CACHE_HALF = 2048;
let dayCacheBase = 0;
const dayMonthCache: (string | undefined)[] = new Array(DAY_CACHE_SPAN);
const dayMonthYearCache: (string | undefined)[] = new Array(DAY_CACHE_SPAN);

// Cached day bounds: any `now` within the same local calendar day hits in 2
// float comparisons without allocating a `Date`.
let cachedTodayStart = Number.NaN;
let cachedTomorrowStart = Number.NaN;
let cachedWeekStart = 0;
let cachedYearStart = 0;
let cachedNextYearStart = 0;
let cachedTodayLocalDay = 0;

function resetCaches() {
  clockCache.fill(undefined);
  dayMonthCache.fill(undefined);
  dayMonthYearCache.fill(undefined);
  cachedTodayStart = Number.NaN;
  cachedTomorrowStart = Number.NaN;
}

function buildTimezoneTable() {
  const nowDate = new Date();
  tzRefOffset = nowDate.getTimezoneOffset();
  clockFmt = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
  resetCaches();

  const startYear = 2020;
  const endYear = nowDate.getFullYear() + 2;
  tzRangeStartMs = Date.UTC(startYear, 0, 1);
  tzRangeEndMs = Date.UTC(endYear + 1, 0, 1);

  // Sample Jan 1 & Jul 1 across the range; if all offsets match, TZ has no DST.
  const firstOff = new Date(tzRangeStartMs).getTimezoneOffset();
  let hasDst = false;
  for (let y = startYear; y <= endYear; y += 1) {
    if (
      new Date(Date.UTC(y, 0, 1)).getTimezoneOffset() !== firstOff ||
      new Date(Date.UTC(y, 6, 1)).getTimezoneOffset() !== firstOff
    ) {
      hasDst = true;
      break;
    }
  }
  if (!hasDst) {
    tzFixedOffsetMs = firstOff * 60_000;
    tzTransMs = new Float64Array(0);
    tzTransOffMs = new Int32Array(0);
    return;
  }

  tzFixedOffsetMs = null;
  const starts: number[] = [tzRangeStartMs];
  const offs: number[] = [firstOff * 60_000];
  let prevOff = firstOff;
  const stepMs = 7 * MS_PER_DAY;
  for (let t = tzRangeStartMs + stepMs; t <= tzRangeEndMs; t += stepMs) {
    const off = new Date(t).getTimezoneOffset();
    if (off !== prevOff) {
      // Binary-search the exact transition minute inside (t - stepMs, t].
      let lo = t - stepMs;
      let hi = t;
      while (hi - lo > 60_000) {
        const mid = Math.floor((lo + hi) * 0.5 / 60_000) * 60_000;
        if (new Date(mid).getTimezoneOffset() === prevOff) lo = mid;
        else hi = mid;
      }
      starts.push(hi);
      offs.push(off * 60_000);
      prevOff = off;
    }
  }
  tzTransMs = Float64Array.from(starts);
  tzTransOffMs = Int32Array.from(offs);
  lastTzStart = 0;
  lastTzEnd = 0;
  lastTzOff = 0;
  prevTzStart = 0;
  prevTzEnd = 0;
  prevTzOff = 0;
}

buildTimezoneTable();

export function refreshFormatters(): void {
  const offset = new Date().getTimezoneOffset();
  if (tzRefOffset !== offset) {
    buildTimezoneTable();
  }
}

function tzOffsetMsAt(at: number): number {
  if (tzFixedOffsetMs !== null) return tzFixedOffsetMs;
  if (at >= lastTzStart && at < lastTzEnd) return lastTzOff;
  if (at >= prevTzStart && at < prevTzEnd) return prevTzOff;
  if (at >= tzRangeStartMs && at < tzRangeEndMs) {
    const len = tzTransMs.length;
    for (let i = len - 1; i >= 0; i -= 1) {
      if (at >= tzTransMs[i]) {
        prevTzStart = lastTzStart;
        prevTzEnd = lastTzEnd;
        prevTzOff = lastTzOff;
        lastTzStart = tzTransMs[i];
        lastTzEnd = i + 1 < len ? tzTransMs[i + 1] : tzRangeEndMs;
        lastTzOff = tzTransOffMs[i];
        return lastTzOff;
      }
    }
    return tzTransOffMs[0];
  }
  return new Date(at).getTimezoneOffset() * 60_000;
}

// Howard Hinnant's civil_from_days: converts local day index (since 1970-01-01)
// to (year, month 0..11, day 1..31) in pure O(1) integer math.
function formatDayCached(localDay: number, sameYear: boolean): string {
  const slot = localDay - dayCacheBase;
  if (slot >= 0 && slot < DAY_CACHE_SPAN) {
    const hit = sameYear ? dayMonthCache[slot] : dayMonthYearCache[slot];
    if (hit !== undefined) return hit;
  }
  const z = localDay + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  if (m <= 2) y += 1;
  const dm = `${d} ${MONTH_SHORT[m - 1]}`;
  const yy = Math.abs(y) % 100;
  const dmy = yy < 10 ? `${dm} 0${yy}` : `${dm} ${yy}`;
  if (slot >= 0 && slot < DAY_CACHE_SPAN) {
    dayMonthCache[slot] = dm;
    dayMonthYearCache[slot] = dmy;
  }
  return sameYear ? dm : dmy;
}

function clockFromMinuteOfDay(minuteOfDay: number, at: number): string {
  const cached = clockCache[minuteOfDay];
  if (cached !== undefined) return cached;
  const formatted = clockFmt.format(at).toLowerCase();
  clockCache[minuteOfDay] = formatted;
  return formatted;
}

function localDayOf(at: number): number {
  return Math.floor((at - tzOffsetMsAt(at)) / MS_PER_DAY);
}

function ensureBounds(now: Now) {
  if (now >= cachedTodayStart && now < cachedTomorrowStart) return;
  const n = new Date(now);
  const y = n.getFullYear();
  const m = n.getMonth();
  const d = n.getDate();
  cachedTodayStart = new Date(y, m, d).getTime();
  cachedTomorrowStart = new Date(y, m, d + 1).getTime();
  cachedWeekStart = new Date(y, m, d - 6).getTime();
  cachedYearStart = new Date(y, 0, 1).getTime();
  cachedNextYearStart = new Date(y + 1, 0, 1).getTime();
  cachedTodayLocalDay = localDayOf(cachedTodayStart + 43_200_000);
  if (dayCacheBase === 0 || Math.abs(cachedTodayLocalDay - (dayCacheBase + DAY_CACHE_HALF)) > 1024) {
    dayCacheBase = cachedTodayLocalDay - DAY_CACHE_HALF;
    dayMonthCache.fill(undefined);
    dayMonthYearCache.fill(undefined);
  }
}

export const localDate = (now: Now) => {
  const d = new Date(now);
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${d.getFullYear()}-${m < 10 ? "0" : ""}${m}-${day < 10 ? "0" : ""}${day}`;
};

export function clockTime(at: number): string {
  const localMs = at - tzOffsetMsAt(at);
  let rem = localMs % MS_PER_DAY;
  if (rem < 0) rem += MS_PER_DAY;
  return clockFromMinuteOfDay(Math.floor(rem / 60_000), at);
}

export function captureDayLabel(at: number): string {
  const d = new Date(at);
  return `${WEEKDAY_LONG[d.getDay()]} ${d.getDate()} ${MONTH_LONG[d.getMonth()]}`;
}

export type Group = "today" | "this week" | "earlier";
export const GROUPS: Group[] = ["today", "this week", "earlier"];
export const GROUP_LABEL: Record<Group, string> = {
  today: "Today",
  "this week": "This week",
  earlier: "Earlier",
};

export function groupOf(at: number, now: Now): Group {
  ensureBounds(now);
  if (at >= cachedTodayStart) return "today";
  if (at >= cachedWeekStart) return "this week";
  return "earlier";
}

export function ageLabel(at: number, now: Now): string {
  ensureBounds(now);
  const localMs = at - tzOffsetMsAt(at);
  if (at >= cachedTodayStart) {
    let rem = localMs % MS_PER_DAY;
    if (rem < 0) rem += MS_PER_DAY;
    return clockFromMinuteOfDay((rem / 60_000) | 0, at);
  }
  const localDay = localMs >= 0 ? (localMs * INV_MS_PER_DAY) | 0 : Math.floor(localMs * INV_MS_PER_DAY);
  if (at >= cachedWeekStart) {
    let wd = (localDay + 4) % 7;
    if (wd < 0) wd += 7;
    return WEEKDAY_SHORT[wd];
  }
  const slot = localDay - dayCacheBase;
  const sameYear = at >= cachedYearStart && at < cachedNextYearStart;
  if (slot >= 0 && slot < DAY_CACHE_SPAN) {
    const hit = sameYear ? dayMonthCache[slot] : dayMonthYearCache[slot];
    if (hit !== undefined) return hit;
  }
  return formatDayCached(localDay, sameYear);
}

// When a thought last came back, in words: "today", "Thursday", "23 Jul".
export function returnedLabel(at: number, now: Now): string {
  ensureBounds(now);
  if (at >= cachedTodayStart) return "today";
  const localDay = localDayOf(at);
  if (at >= cachedWeekStart) {
    let wd = (localDay + 4) % 7;
    if (wd < 0) wd += 7;
    return WEEKDAY_LONG[wd];
  }
  return formatDayCached(localDay, at >= cachedYearStart && at < cachedNextYearStart);
}

// The thought view's header, in the composer's form: "Tuesday · 9:41 am",
// or "8 Jul · 9:41 am" once the weekday alone would be ambiguous ("8 Jul 25"
// from another year). Lists keep ageLabel's shorthand.
export function dateLine(at: number, now: Now): string {
  ensureBounds(now);
  const localMs = at - tzOffsetMsAt(at);
  const localDay = Math.floor(localMs / MS_PER_DAY);
  let rem = localMs % MS_PER_DAY;
  if (rem < 0) rem += MS_PER_DAY;
  const clock = clockFromMinuteOfDay(Math.floor(rem / 60_000), at);
  let day: string;
  if (at < cachedWeekStart) {
    day = formatDayCached(localDay, at >= cachedYearStart && at < cachedNextYearStart);
  } else {
    let wd = (localDay + 4) % 7;
    if (wd < 0) wd += 7;
    day = WEEKDAY_LONG[wd];
  }
  return `${day} · ${clock}`;
}

export const firstLine = (text: string) => {
  const nl = text.indexOf("\n");
  return nl === -1 ? text : text.slice(0, nl);
};

// What a list row shows of a thought — the same rule the server applies
// when it builds `preview`, so an optimistic row matches the real one.
export const PREVIEW_LIMIT = 160;

export function previewOf(text: string): string {
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    const lineEnd =
      end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = text.slice(start, lineEnd).trim();
    if (line.length > 0) return line.slice(0, PREVIEW_LIMIT);
    start = end + 1;
  }
  return "";
}

// One ordering everywhere the collection renders (the page, the rail):
// today's returned thought pinned first, held apart, then the groups.
// Single O(N) pass with cached day bounds (zero per-row Date allocations).
export function orderRows<T extends { _id: string; createdAt: number }>(
  rows: T[],
  resurfacedId: string | null,
  now: Now,
): { pinned: T | null; groups: { group: Group; rows: T[] }[] } {
  ensureBounds(now);
  const todayStart = cachedTodayStart;
  const weekStart = cachedWeekStart;
  let pinned: T | null = null;
  const todayRows: T[] = [];
  const weekRows: T[] = [];
  const earlierRows: T[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (resurfacedId !== null && row._id === resurfacedId) {
      pinned = row;
      continue;
    }
    const at = row.createdAt;
    if (at >= todayStart) todayRows.push(row);
    else if (at >= weekStart) weekRows.push(row);
    else earlierRows.push(row);
  }

  const groups: { group: Group; rows: T[] }[] = [];
  if (todayRows.length > 0) groups.push({ group: "today", rows: todayRows });
  if (weekRows.length > 0) groups.push({ group: "this week", rows: weekRows });
  if (earlierRows.length > 0) groups.push({ group: "earlier", rows: earlierRows });
  return { pinned, groups };
}

// How long a thought has been held, counted in the viewer's days: "held
// 3d" on a card, "Held 3 days" on the thought's own chip.
export function heldAge(heldAt: number, now: Now): { short: string; long: string } {
  ensureBounds(now);
  const days = cachedTodayLocalDay - localDayOf(heldAt);
  if (days <= 0) return { short: "today", long: "today" };
  if (days < 7) return { short: `${days}d`, long: `${days} day${days === 1 ? "" : "s"}` };
  if (days < 30) {
    const w = Math.floor(days / 7);
    return { short: `${w}w`, long: `${w} week${w === 1 ? "" : "s"}` };
  }
  if (days < 365) {
    const mo = Math.floor(days / 30);
    return { short: `${mo}mo`, long: `${mo} month${mo === 1 ? "" : "s"}` };
  }
  const y = Math.floor(days / 365);
  return { short: `${y}y`, long: `${y} year${y === 1 ? "" : "s"}` };
}

// The start of a text, cut at a word and never after a stop, so the
// ellipsis is the only mark at the end ("Tuesday…", not "Tuesday.…").
export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const word = cut.slice(0, Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("\n")));
  return `${word.replace(/[\s.,;:!?—–-]+$/, "")}…`;
}
