// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type RouteComponent,
  RouterProvider,
} from "@tanstack/react-router";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Route as HomeRoute } from "../../routes/index";
import { localDate } from "./format";
import { Rail } from "./Rail";
import { writeCached } from "./useCachedQuery";
import { forgetCollection } from "./useCollection";

// Every visit paints the remembered collection first and signs in to Convex
// after. These render the real rail and the real home list over that switch.

const convex = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    auth: { isAuthenticated: false, isLoading: true },
    listeners,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prewarmed: [] as string[],
    rowRenders: 0,
  };
});

vi.mock("convex/react", async () => {
  const { useSyncExternalStore } = await import("react");
  const { getFunctionName } = await import("convex/server");
  type Query = Parameters<typeof getFunctionName>[0];
  const mutation = Object.assign(() => Promise.resolve(null), {
    withOptimisticUpdate: () => mutation,
  });
  const client = {
    prewarmQuery: ({ query, args }: { query: Query; args: { thoughtId: string } }) =>
      convex.prewarmed.push(`${getFunctionName(query)} ${args.thoughtId}`),
    watchQuery: () => ({
      localQueryResult: () => undefined,
      onUpdate: () => () => {},
    }),
  };
  return {
    useConvex: () => client,
    useConvexAuth: () => useSyncExternalStore(convex.subscribe, () => convex.auth),
    useMutation: () => mutation,
    useQuery: () => undefined, // the live answers are still on their way
  };
});

vi.mock("@clerk/clerk-react", () => ({
  useAuth: () => ({ isLoaded: true, userId: "user_test" }),
}));

vi.mock("./CaptureField", () => ({ CaptureField: () => null }));

// Every row here is held, and only a held row draws the filled bookmark
// beside its age: once per render, which makes it the render counter.
vi.mock("../ui/Icons", async (original) => ({
  ...(await original<typeof import("../ui/Icons")>()),
  BookmarkSimple: (props: { "aria-label"?: string }) => {
    if (props["aria-label"] === "held") convex.rowRenders++;
    return null;
  },
}));

const ROWS = 60;
let host: HTMLDivElement;
let reactRoot: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  convex.auth = { isAuthenticated: false, isLoading: true };
  convex.prewarmed.length = 0;
  convex.rowRenders = 0;
  host = document.createElement("div");
  document.body.append(host);
  reactRoot = createRoot(host);
});

afterEach(async () => {
  await act(async () => reactRoot.unmount());
  host.remove();
  forgetCollection();
});

async function mount(name: string, width: number, component?: RouteComponent) {
  type Viewport = { setViewport: (size: { width: number }) => void };
  (window as unknown as { happyDOM: Viewport }).happyDOM.setViewport({ width });
  writeCached("user_test", "collection", {
    date: localDate(Date.now()),
    answer: {
      resurfacedId: null,
      thoughts: Array.from({ length: ROWS }, (_, i) => ({
        _id: `${name}${i}`,
        preview: `An unfinished thought, number ${i}`,
        createdAt: Date.now() - i * 3_600_000,
        heldAt: 1,
      })),
    },
  });
  const root = createRootRoute();
  const page = (path: string, component?: RouteComponent) =>
    createRoute({ getParentRoute: () => root, path, component });
  const router = createRouter({
    routeTree: root.addChildren([page("/", component), page("/thought/$thoughtId")]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  await act(async () =>
    reactRoot.render(
      <StrictMode>
        <RouterProvider router={router} />
      </StrictMode>,
    ),
  );
}

// Returns how many rows rendered because the session changed.
async function setSession(isAuthenticated: boolean) {
  convex.rowRenders = 0;
  await act(async () => {
    convex.auth = { isAuthenticated, isLoading: false };
    for (const listener of [...convex.listeners]) listener();
  });
  return convex.rowRenders;
}

// Returns the queries that pressing the row starts.
function press(thoughtId: string) {
  convex.prewarmed.length = 0;
  const row = host.querySelector(`a[href="/thought/${thoughtId}"]`);
  act(() => void row!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  return [...convex.prewarmed];
}

it.each<[string, number, RouteComponent | undefined]>([
  ["rail", 1280, Rail],
  ["home", 390, HomeRoute.options.component],
])("%s rows sit out session changes, and prewarm only with a session", async (name, width, page) => {
  await mount(name, width, page);
  expect(host.querySelectorAll('a[href^="/thought/"]')).toHaveLength(ROWS);
  expect(convex.rowRenders).toBeGreaterThanOrEqual(ROWS);
  const queries = (id: string) => [`thoughts:view ${id}`, `thoughts:notes ${id}`];

  expect(press(`${name}1`)).toEqual([]);

  expect(await setSession(true)).toBe(0);
  // The press before the session did not use up this one.
  expect(press(`${name}1`)).toEqual(queries(`${name}1`));

  expect(await setSession(false)).toBe(0);
  expect(press(`${name}2`)).toEqual([]);

  expect(await setSession(true)).toBe(0);
  expect(press(`${name}2`)).toEqual(queries(`${name}2`));
});
