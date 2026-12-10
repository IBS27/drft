import { useUser } from "@clerk/clerk-react";
import { useConvexAuth, useMutation } from "convex/react";
import { api } from "@drft/backend/convex/_generated/api";
import { memo, useEffect } from "react";

const ENSURED_KEY = "drft:settings:ensured";
const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function clearEnsuredSettings(): void {
  try {
    window.localStorage.removeItem(ENSURED_KEY);
  } catch {
    // Ignore storage failures.
  }
}

// Standalone leaf component so Clerk `useUser()` refreshes never re-render Root.
// Remembers the last ensured (userId, timezone, email) tuple so returning loads
// don't fire a no-op settings:ensure write transaction on every page load.
export const EnsureSettings = memo(function EnsureSettings() {
  const { isAuthenticated } = useConvexAuth();
  const ensure = useMutation(api.settings.ensure);
  const { user } = useUser();
  const userId = user?.id;
  const email = user?.primaryEmailAddress?.emailAddress;

  useEffect(() => {
    if (!isAuthenticated || !userId) return;
    const tuple = `${userId}|${TIMEZONE}|${email ?? ""}`;
    try {
      if (window.localStorage.getItem(ENSURED_KEY) === tuple) return;
    } catch {
      // Storage denied — fall through and ensure once.
    }
    void ensure({ timezone: TIMEZONE, email }).then(() => {
      try {
        window.localStorage.setItem(ENSURED_KEY, tuple);
      } catch {
        // Ignore storage failures.
      }
    });
  }, [ensure, isAuthenticated, userId, email]);

  return null;
});
