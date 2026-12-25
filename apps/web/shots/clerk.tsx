// Stands in for @clerk/clerk-react in the shots build (vite.shots.config.ts).
// Always signed in, unless the page was opened with ?signin.
import type { ReactNode } from "react";

const signedIn = !new URLSearchParams(window.location.search).has("signin");

const auth = {
  isLoaded: true,
  isSignedIn: signedIn,
  userId: signedIn ? "user_shots" : null,
  sessionId: signedIn ? "session_shots" : null,
};
const user = {
  user: signedIn
    ? {
        id: "user_shots",
        primaryEmailAddress: { emailAddress: "someone@example.com" },
        externalAccounts: [],
      }
    : null,
};
const clerk = { session: null, signOut: async () => {} };
const signIn = { isLoaded: true, signIn: { authenticateWithRedirect: async () => {} } };

export const ClerkProvider = ({ children }: { children: ReactNode }) => children;
export const SignOutButton = ({ children }: { children: ReactNode }) => children;
export const AuthenticateWithRedirectCallback = () => null;
export const useAuth = () => auth;
export const useUser = () => user;
export const useClerk = () => clerk;
export const useSignIn = () => signIn;
