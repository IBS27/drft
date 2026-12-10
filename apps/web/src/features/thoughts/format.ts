// Time, the way the collection speaks it: today "9:41", this week "tue",
// earlier "8 jul". All grouping is in the viewer's local timezone.

type Now = number;

const dayStart = (d: Date, daysBack = 0) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack).getTime();

export const localDate = (now: Now) => {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// Cached day bounds for the most recent `now` timestamp: grouping and
// formatting 500 rows for the same `now` computes todayStart, weekStart, and
// year ONCE instead of allocating ~3,000 Date objects per render.
let cachedBoundsNow = Number.NaN;
let cachedTodayStart = 0;
let cachedWeekStart = 0;
let cachedYear = 0;

function boundsFor(now: Now) {
  if (now !== cachedBoundsNow) {
    const n = new Date(now);
    const y = n.getFullYear();
    const m = n.getMonth();
    const d = n.getDate();
    cachedTodayStart = new Date(y, m, d).getTime();
    cachedWeekStart = new Date(y, m, d - 6).getTime();
    cachedYear = y;
    cachedBoundsNow = now;
  }
  return {
    todayStart: cachedTodayStart,
    weekStart: cachedWeekStart,
    year: cachedYear,
  };
}

// Formatters are kept: building one costs far more than using it. Refreshed
// when the timezone offset changes (checked on rollover/visibility rather
// than on every single row).
function build() {
  return {
    offset: new Date().getTimezoneOffset(),
    clock: new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" }),
    weekdayShort: new Intl.DateTimeFormat("en-US", { weekday: "short" }),
    weekdayLong: new Intl.DateTimeFormat("en-US", { weekday: "long" }),
    monthShort: new Intl.DateTimeFormat("en-US", { month: "short" }),
    monthLong: new Intl.DateTimeFormat("en-US", { month: "long" }),
  };
}
let built = build();

export function refreshFormatters(): void {
  const offset = new Date().getTimezoneOffset();
  if (built.offset !== offset) {
    built = build();
    cachedBoundsNow = Number.NaN;
  }
}

export function clockTime(at: number): string {
  return built.clock.format(at).toLowerCase();
}

export function captureDayLabel(at: number): string {
  const d = new Date(at);
  return `${built.weekdayLong.format(d)} ${d.getDate()} ${built.monthLong.format(d)}`;
}

export type Group = "today" | "this week" | "earlier";
export const GROUPS: Group[] = ["today", "this week", "earlier"];
export const GROUP_LABEL: Record<Group, string> = {
  today: "Today",
  "this week": "This week",
  earlier: "Earlier",
};

export function groupOf(at: number, now: Now): Group {
  const { todayStart, weekStart } = boundsFor(now);
  if (at >= todayStart) return "today";
  if (at >= weekStart) return "this week";
  return "earlier";
}

export function ageLabel(at: number, now: Now): string {
  const { todayStart, weekStart, year } = boundsFor(now);
  if (at >= todayStart) return built.clock.format(at).toLowerCase();
  if (at >= weekStart) return built.weekdayShort.format(at);
  const d = new Date(at);
  const dy = d.getFullYear();
  const dayMonth = `${d.getDate()} ${built.monthShort.format(d)}`;
  return dy === year ? dayMonth : `${dayMonth} ${String(dy).slice(2)}`;
}

// When a thought last came back, in words: "today", "Thursday", "23 Jul".
export function returnedLabel(at: number, now: Now): string {
  const { todayStart, weekStart } = boundsFor(now);
  if (at >= todayStart) return "today";
  if (at >= weekStart) return built.weekdayLong.format(at);
  return ageLabel(at, now);
}

// The thought view's header, in the composer's form: "Tuesday · 9:41 am",
// or "8 Jul · 9:41 am" once the weekday alone would be ambiguous ("8 Jul 25"
// from another year). Lists keep ageLabel's shorthand.
export function dateLine(at: number, now: Now): string {
  const { weekStart, year } = boundsFor(now);
  const d = new Date(at);
  let day: string;
  if (at < weekStart) {
    day = `${d.getDate()} ${built.monthShort.format(d)}`;
    if (d.getFullYear() !== year) day += ` ${String(d.getFullYear()).slice(2)}`;
  } else {
    day = built.weekdayLong.format(d);
  }
  return `${day} · ${built.clock.format(d).toLowerCase()}`;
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
// Single O(N) pass with hoisted day bounds (no per-row Date allocations).
export function orderRows<T extends { _id: string; createdAt: number }>(
  rows: T[],
  resurfacedId: string | null,
  now: Now,
): { pinned: T | null; groups: { group: Group; rows: T[] }[] } {
  const { todayStart, weekStart } = boundsFor(now);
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
  const { todayStart } = boundsFor(now);
  const days = Math.round((todayStart - dayStart(new Date(heldAt))) / 86_400_000);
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
