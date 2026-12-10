import { useAuth } from "@clerk/clerk-react";
import { createRootRoute, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { api } from "@drft/backend/convex/_generated/api";
import { useConvexAuth, useQuery } from "convex/react";
import { lazy, memo, Suspense, useEffect, useState } from "react";
import { logAuthEvent } from "../features/auth/authLog";
import { clearRememberedSession } from "../features/auth/rememberedSession";
import { readSeenUser, writeSeenUser } from "../features/auth/seenUser";
import { HoldLayer } from "../features/held/HoldLayer";
import { FindSheet } from "../features/search/FindSheet";
import { EnsureSettings } from "../features/settings/useEnsureSettings";
import { useRailAllowed } from "../features/thoughts/railPresence";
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

// Lightweight Esc handler for narrow desktop windows when the Rail is unmounted.
const NarrowKeyboard = memo(function NarrowKeyboard() {
  const navigate = useNavigate();
  const activeId = useRouterState({
    select: (s) =>
      s.matches.find((match) => match.routeId === "/thought/$thoughtId")
        ?.params.thoughtId ?? null,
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

  useEffect(() => {
    if (!activeId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA")
      )
        return;
      if (document.querySelector("[data-overlay]") !== null) return;
      void navigate({ to: backTo });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeId, backTo, navigate]);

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
