import { useAuth } from "@clerk/clerk-react";
import { createRootRoute, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { api } from "@drft/backend/convex/_generated/api";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { useConvexAuth, useQuery } from "convex/react";
import { lazy, memo, Suspense, useEffect, useMemo, useState } from "react";
import { logAuthEvent } from "../features/auth/authLog";
import { clearRememberedSession } from "../features/auth/rememberedSession";
import { readSeenUser, writeSeenUser } from "../features/auth/seenUser";
import { HoldLayer } from "../features/held/HoldLayer";
import { FindSheet } from "../features/search/FindSheet";
import { EnsureSettings } from "../features/settings/useEnsureSettings";
import { orderRows } from "../features/thoughts/format";
import { useRailAllowed } from "../features/thoughts/railPresence";
import { useCachedQuery } from "../features/thoughts/useCachedQuery";
import { useThoughtPrewarm } from "../features/thoughts/useThoughtPrewarm";
import { useToday } from "../features/thoughts/useToday";
import { ConnectionNote } from "../features/ui/ConnectionNote";
import { useDesktop } from "../features/ui/useDesktop";
import { Waiting } from "../features/ui/Waiting";

// Lazy-load cold-path / viewport-specific surfaces so returning mobile users
// never parse SignIn, ConnectionsPrompt, or the desktop Rail on initial boot.
const SignIn = lazy(() =>
  import("../features/auth/SignIn").then((m) => ({ default: m.SignIn })),
);
const ConnectionsPrompt = lazy(() =>
  import("../features/consent/ConnectionsPrompt").then((m) => ({
    default: m.ConnectionsPrompt,
  })),
);
const Rail = lazy(() => import("../features/thoughts/Rail"));

export const Route = createRootRoute({ component: Root });

const RAIL_PAGES: ReadonlySet<string> = new Set([
  "/",
  "/thought/$thoughtId",
  "/held",
  "/resting",
  "/settings",
]);

const FROM_HELD = { from: "held" as const };
const FROM_HOME = {};

// Keyboard navigation (Esc, j/k) for narrow desktop windows when the desktop
// Rail is unmounted. Reuses the cached `thoughts:collection` query so j/k
// steps through the exact same ordered list as the Rail.
const NarrowKeyboard = memo(function NarrowKeyboard() {
  const navigate = useNavigate();
  const { isAuthenticated } = useConvexAuth();
  const { dayStart: now, date } = useToday();
  const prewarm = useThoughtPrewarm();
  const data = useCachedQuery(
    api.thoughts.collection,
    isAuthenticated ? { date } : "skip",
    `collection:${date}`,
  );
  const activeId = useRouterState({
    select: (s) =>
      (s.matches.find((match) => match.routeId === "/thought/$thoughtId")
        ?.params.thoughtId as Id<"thoughts"> | undefined) ?? null,
  });
  const fromHeld = useRouterState({
    select: (s) =>
      s.matches.some(
        (match) =>
          match.routeId === "/thought/$thoughtId" &&
          match.search.from === "held",
      ),
  });
  const backTo = fromHeld ? "/held" : "/";
  const search = fromHeld ? FROM_HELD : FROM_HOME;

  const flat = useMemo(() => {
    if (!data) return [];
    const ordered = orderRows(data.thoughts, data.resurfacedId, now);
    return [
      ...(ordered.pinned ? [ordered.pinned._id] : []),
      ...ordered.groups.flatMap(({ rows }) => rows.map((t) => t._id)),
    ];
  }, [data, now]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA")
      )
        return;
      if (document.querySelector("[data-overlay]") !== null) return;
      if (e.key === "Escape") {
        if (activeId) void navigate({ to: backTo });
        return;
      }
      if (e.key !== "j" && e.key !== "k") return;
      const i = activeId ? flat.indexOf(activeId) : -1;
      if (activeId && i === -1) return;
      const next = flat[i + (e.key === "j" ? 1 : -1)];
      if (next) {
        if (activeId) prewarm(activeId);
        prewarm(next);
        void navigate({
          to: "/thought/$thoughtId",
          params: { thoughtId: next },
          search,
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeId, backTo, flat, navigate, prewarm, search]);

  return null;
});

function Root() {
  const onCallback = useRouterState({
    select: (s) => s.location.pathname === "/sso-callback",
  });
  const page = useRouterState({
    select: (s) => s.matches[s.matches.length - 1]?.routeId,
  });
  const desktop = useDesktop();
  const railAllowed = useRailAllowed();
  const { isAuthenticated } = useConvexAuth();
  const { isLoaded, isSignedIn, userId } = useAuth();
  const signedOut = isLoaded && !isSignedIn;
  const [seen, setSeen] = useState(() => readSeenUser() !== null);
  if (isAuthenticated && !seen) setSeen(true);
  if (signedOut && seen) setSeen(false);
  const consent = useQuery(api.consent.get, isAuthenticated ? {} : "skip");

  useEffect(() => {
    if (signedOut) {
      if (readSeenUser() !== null) logAuthEvent("clerk-signed-out");
      clearRememberedSession();
    } else if (isAuthenticated) writeSeenUser(userId ?? null);
  }, [signedOut, isAuthenticated, userId]);

  if (onCallback) return <Outlet />;

  if (signedOut) {
    return (
      <Suspense fallback={<Waiting />}>
        <SignIn />
      </Suspense>
    );
  }
  if (!isAuthenticated && !seen)
    return (
      <>
        <Waiting />
        {isSignedIn && <ConnectionNote />}
      </>
    );
  if (isAuthenticated && consent === null) {
    return (
      <Suspense fallback={<Waiting />}>
        <ConnectionsPrompt />
      </Suspense>
    );
  }

  const showDesktopRail =
    desktop &&
    railAllowed &&
    page !== undefined &&
    (RAIL_PAGES.has(page) || page === "/connections");

  return (
    <>
      <EnsureSettings />
      {showDesktopRail ? (
        <Suspense fallback={null}>
          <Rail />
        </Suspense>
      ) : (
        <NarrowKeyboard />
      )}
      <Outlet />
      <FindSheet />
      <HoldLayer />
      <ConnectionNote />
    </>
  );
}
