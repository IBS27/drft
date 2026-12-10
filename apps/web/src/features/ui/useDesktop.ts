import { useSyncExternalStore } from "react";

// Where the layout turns: from here up the rail is on screen and the
// collection lives in it (Tailwind's lg).
const DESKTOP = "(min-width: 64rem)";

let media: MediaQueryList | null = null;
function getMedia(): MediaQueryList {
  media ??= window.matchMedia(DESKTOP);
  return media;
}

function subscribe(listener: () => void): () => void {
  const m = getMedia();
  m.addEventListener("change", listener);
  return () => m.removeEventListener("change", listener);
}

function getSnapshot(): boolean {
  return getMedia().matches;
}

// Whether the window is wide enough for the rail. Answered synchronously via
// one shared MediaQueryList subscription across all consumers.
export function useDesktop(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
