import { ClerkProvider } from "@clerk/clerk-react";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { ConvexReactClient } from "convex/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexClerkProvider } from "./features/auth/ConvexClerkProvider";
import { DeferredAnalytics } from "./features/ui/DeferredAnalytics";
import { routeTree } from "./routeTree.gen";
import "./index.css";

// Fallback Clerk preconnect when not already injected at build time in index.html.
function clerkOrigin(key: string | undefined): string | null {
  const encoded = key?.replace(/^pk_(?:test|live)_/, "");
  if (!encoded || encoded === key) return null;
  try {
    const host = atob(encoded).replace(/\$$/, "");
    return /^[\w.-]+$/.test(host) ? `https://${host}` : null;
  } catch {
    return null;
  }
}

const origin = clerkOrigin(import.meta.env.VITE_CLERK_PUBLISHABLE_KEY);
if (origin && !document.head.querySelector(`link[rel="preconnect"][href="${origin}"]`)) {
  const link = document.createElement("link");
  link.rel = "preconnect";
  link.crossOrigin = "anonymous";
  link.href = origin;
  document.head.appendChild(link);
}

const CHUNK_RELOAD_KEY = "drft.chunkReloadAt";
window.addEventListener("vite:preloadError", () => {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY));
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    return;
  }
  window.location.reload();
});

const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL);
const router = createRouter({
  routeTree,
  scrollRestoration: true,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ClerkProvider publishableKey={import.meta.env.VITE_CLERK_PUBLISHABLE_KEY}>
      <ConvexClerkProvider client={convex}>
        <RouterProvider router={router} />
      </ConvexClerkProvider>
      <DeferredAnalytics />
    </ClerkProvider>
  </StrictMode>,
);
