import { useUser } from "@clerk/clerk-react";
import { useConvexAuth, useMutation } from "convex/react";
import { api } from "@drft/backend/convex/_generated/api";
import { memo, useEffect } from "react";

// Standalone leaf component so Clerk `useUser()` refreshes never re-render Root.
// Always lets the server check whether the device's current timezone or email
// differs (e.g. after iOS updated the timezone while traveling); `settings:ensure`
// skips writing when nothing changed.
export const EnsureSettings = memo(function EnsureSettings() {
  const { isAuthenticated } = useConvexAuth();
  const ensure = useMutation(api.settings.ensure);
  const { user } = useUser();
  const userId = user?.id;
  const email = user?.primaryEmailAddress?.emailAddress;

  useEffect(() => {
    if (!isAuthenticated || !userId) return;
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    void ensure({ timezone, email });
  }, [ensure, isAuthenticated, userId, email]);

  return null;
});
