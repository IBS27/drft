import { SignOutButton, useUser } from "@clerk/clerk-react";
import { createFileRoute } from "@tanstack/react-router";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { api } from "@drft/backend/convex/_generated/api";
import { useEffect, useMemo, useRef, useState } from "react";
import { clearRememberedSession } from "../features/auth/rememberedSession";
import { DeleteAccount } from "../features/settings/DeleteAccount";
import { ArrowUpRight, CaretDown, SignOut } from "../features/ui/Icons";
import { PageHeader } from "../features/ui/PageHeader";

export const Route = createFileRoute("/settings")({ component: Settings });

const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const TIMEZONE_CITY = TIMEZONE.split("/").pop()?.replaceAll("_", " ");
const BASE_TIME_OPTIONS: ReadonlyArray<{ value: string; label: string }> = Array.from(
  { length: 48 },
  (_, i) => {
    const hours = String(Math.floor(i / 2)).padStart(2, "0");
    const value = `${hours}:${i % 2 === 0 ? "00" : "30"}`;
    return { value, label: clockLabel(value) };
  },
);

// Nearly empty by design: the daily email time is the only real
// preference the product has. The server sends the email, so the time
// lives in Convex (docs/experience.html §07) — this page writes through.
// Alongside it, the permission connections need (consent.ts).
function Settings() {
  const { user } = useUser();
  const { isAuthenticated } = useConvexAuth();
  // The page can render before auth lands; ask only once it has.
  const settings = useQuery(api.settings.get, isAuthenticated ? {} : "skip");
  const save = useMutation(api.settings.save);
  const [time, setTime] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const consent = useQuery(api.consent.get, isAuthenticated ? {} : "skip");
  const setConnections = useMutation(
    api.consent.setAiConnections,
  ).withOptimisticUpdate((store, { allowed }) =>
    store.setQuery(api.consent.get, {}, { aiConnections: allowed }),
  );
  const [connectionsFailed, setConnectionsFailed] = useState(false);
  // Never asked reads as off — nothing is sent until allowed.
  const connections = consent?.aiConnections ?? false;

  const timezone = TIMEZONE;
  const loaded = settings !== undefined;
  const shown = time ?? settings?.sendTime ?? (loaded ? "08:00" : "");
  const email =
    settings?.email ?? user?.primaryEmailAddress?.emailAddress ?? "";
  const options = useMemo(() => timeOptions(shown), [shown]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const change = (value: string) => {
    if (!value) return;
    setTime(value);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      void save({
        sendTime: value,
        timezone,
        email: user?.primaryEmailAddress?.emailAddress,
      })
        .then(() => setFailed(false))
        .catch(() => setFailed(true));
    }, 400);
  };

  const toggleConnections = () => {
    void setConnections({ allowed: !connections })
      .then(() => setConnectionsFailed(false))
      .catch(() => setConnectionsFailed(true));
  };

  return (
    <main className="min-h-dvh">
      <div className="flex min-h-dvh flex-col lg:pl-72 xl:pl-80">
      {/* Who you are is context, not a setting: the page's one line. */}
      <PageHeader
        title="Settings"
        description={
          <span className="flex min-w-0 items-center gap-1">
            Signed in as
            {email ? (
              <span className="min-w-0 truncate text-pt">{email}</span>
            ) : (
              <span className="inline-block h-2 w-[20ch] max-w-full rounded-full bg-line" />
            )}
          </span>
        }
      />

      <section className="mx-auto flex w-full max-w-[688px] flex-1 flex-col gap-4 px-5 pt-0 pb-16 md:px-10">
        <div className={SURFACE}>

          {/* Words on the left, the control centred against the whole row. */}
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-3.5">
            <label htmlFor="settings-send-time" className="col-start-1 row-start-1 text-[15px] text-ink">
              Daily thought
            </label>
            <div className="col-span-2 row-start-2 sm:col-span-1">
              <div className="mt-1 text-[14px] text-pretty text-pl">
                One thought returns each morning, {TIMEZONE_CITY} time
              </div>
              {failed && (
                <div role="status" className="mt-1 text-[13px] text-dot-ink">
                  Couldn't save. Change it again to retry.
                </div>
              )}
            </div>
              <span className="relative col-start-2 row-start-1 inline-flex flex-none items-center sm:row-span-2">
              <select
                id="settings-send-time"
                value={shown}
                disabled={!loaded}
                onChange={(e) => change(e.target.value)}
                className="h-8 cursor-pointer appearance-none rounded-full bg-pg pr-8 dark:bg-[color-mix(in_oklab,var(--scr)_88%,var(--ink))] pl-3.5 text-[14px] text-ink tabular-nums ring-1 ring-line outline-none ring-inset hover:ring-pl/50 focus-visible:ring-pl/50"
              >
                {options.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <CaretDown aria-hidden="true" className="pointer-events-none absolute right-3 text-[13px] text-pl" />
              </span>
          </div>

          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-3.5">
            <span className="col-start-1 row-start-1 text-[15px] text-ink">Connections</span>
            <div className="col-span-2 row-start-2 sm:col-span-1">
              <div className="mt-1 text-[14px] text-pretty text-pl">
                Thought text is sent to OpenAI to find echoes
              </div>
              {connectionsFailed && (
                <div role="status" className="mt-1 text-[13px] text-dot-ink">
                  Couldn't save. Change it again to retry.
                </div>
              )}
            </div>
              <button
                type="button"
                role="switch"
                aria-checked={connections}
                aria-label="Connections"
                disabled={consent === undefined}
                onClick={toggleConnections}
                className={`relative col-start-2 row-start-1 h-6 w-10 flex-none rounded-full transition-colors before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-[''] sm:row-span-2 ${
                  consent === undefined
                    ? "invisible"
                    : connections
                      ? "bg-switch"
                      : "bg-line ring-1 ring-pl ring-inset"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`absolute top-0.5 left-0.5 flex size-5 items-center justify-center rounded-full bg-knob dark:ring-1 dark:ring-pl/60 shadow-[0_1px_3px_color-mix(in_oklab,var(--ink)_30%,transparent)] transition-transform ${
                    connections ? "translate-x-4" : ""
                  }`}
                >
                </span>
              </button>
          </div>
        </div>

        <div className={SURFACE}>
          <a href="/privacy" target="_blank" rel="noreferrer" className={LINK_ROW}>
            Privacy policy
            <ArrowUpRight aria-hidden="true" className="text-[16px] text-pl" />
          </a>
          <SignOutButton>
            <button type="button" onClick={clearRememberedSession} className={LINK_ROW}>
              Sign out
              <SignOut aria-hidden="true" className="text-[16px] text-pl" />
            </button>
          </SignOutButton>
        </div>

        <div className={`${SURFACE} mt-4`}>
          <DeleteAccount />
        </div>
      </section>
      </div>
    </main>
  );
}

// Every half hour of the day, plus the saved time if it falls between
// (set to the minute on iOS), so the picker always shows what is stored.
function timeOptions(current: string): ReadonlyArray<{ value: string; label: string }> {
  if (!current || BASE_TIME_OPTIONS.some((o) => o.value === current)) {
    return BASE_TIME_OPTIONS;
  }
  return [...BASE_TIME_OPTIONS, { value: current, label: clockLabel(current) }].sort(
    (a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
  );
}

// "08:00" reads "8:00 am", as times do everywhere else in the room.
function clockLabel(value: string): string {
  const [h, m] = value.split(":").map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

// Settings groups its rows on quiet surfaces, divided by hairlines.
const SURFACE =
  "divide-y divide-line rounded-[14px] border border-line bg-scr";
const LINK_ROW =
  "flex w-full items-center justify-between gap-4 px-4 py-3.5 text-left text-[15px] text-ink transition-colors first:rounded-t-[13px] last:rounded-b-[13px] hover:bg-tint";
