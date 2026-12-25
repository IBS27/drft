// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route as HomeRoute } from "../../routes/index";
import { clip, localDate } from "./format";
import { Rail } from "./Rail";
import { writeCached } from "./useCachedQuery";

// The collection holds up to 500 rows (COLLECTION_LIMIT, packages/backend).
// Moving from one thought to the next may re-render the row that was open and
// the row that now is — never the whole list. These tests render the real
// Rail, and the real home list, under a real router and count the work each
// navigation does, so that cannot quietly regress.

type Thought = { _id: string; preview: string; createdAt: number; heldAt?: number };

const backend = vi.hoisted(() => ({
  // What `useQuery` answers, by function name. Absent means still loading.
  answers: new Map<string, unknown>(),
  prewarmed: [] as string[],
}));

vi.mock("convex/react", async () => {
  const { getFunctionName } = await import("convex/server");
  type Reference = Parameters<typeof getFunctionName>[0];
  const mutation = Object.assign(() => Promise.resolve(null), {
    withOptimisticUpdate: () => mutation,
  });
  const client = {
    prewarmQuery: ({ query, args }: { query: Reference; args: { thoughtId?: string } }) => {
      if (getFunctionName(query) === "thoughts:view" && args.thoughtId)
        backend.prewarmed.push(args.thoughtId);
    },
  };
  return {
    useConvex: () => client,
    useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
    useMutation: () => mutation,
    useQuery: (query: Reference, args: unknown) =>
      args === "skip" ? undefined : backend.answers.get(getFunctionName(query)),
  };
});

vi.mock("@clerk/clerk-react", () => ({
  useAuth: () => ({ isLoaded: true, userId: "user_test" }),
}));

vi.mock("./CaptureField", () => ({ CaptureField: () => null }));

// Every rail row clips its preview once per render: the render counter.
vi.mock("./format", async (original) => {
  const actual = await original<typeof import("./format")>();
  return { ...actual, clip: vi.fn(actual.clip) };
});

// 500 rows mount in about a second; leave room for a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const DAY = 86_400_000;
const today = new Date();
const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();

function thoughts(count: number): Thought[] {
  return Array.from({ length: count }, (_, i) => ({
    _id: `thought${i}`,
    preview: `An unfinished thought, number ${i}, long enough to need clipping in the rail`,
    // Spread over Today, This week and Earlier.
    createdAt: dayStart + 1_000 - Math.floor((i * 30 * DAY) / count),
    heldAt: i % 7 === 3 ? dayStart : undefined,
  }));
}

// `rail` mounts the desktop rail beside the pages; without it the home page
// is the real one (routes/index), which lists the collection itself below
// the desktop breakpoint — where the test DOM's window sits.
function testRouter(initial: string, rail: boolean) {
  const root = createRootRoute({
    component: () => (
      <>
        {rail && <Rail />}
        <Outlet />
      </>
    ),
  });
  const page = (path: string) =>
    createRoute({ getParentRoute: () => root, path, component: () => null });
  const thought = createRoute({
    getParentRoute: () => root,
    path: "/thought/$thoughtId",
    component: () => null,
    // The same rule as routes/thought.$thoughtId.tsx.
    validateSearch: (search: Record<string, unknown>): { from?: "held" } =>
      search.from === "held" ? { from: "held" } : {},
  });
  const home = rail
    ? page("/")
    : // As routeTree.gen.ts attaches it.
      HomeRoute.update({ id: "/", path: "/", getParentRoute: () => root } as never);
  return createRouter({
    routeTree: root.addChildren([
      home,
      page("/held"),
      page("/resting"),
      page("/settings"),
      page("/connections"),
      thought,
    ]),
    history: createMemoryHistory({ initialEntries: [initial] }),
    defaultPreload: "intent",
  });
}

type TestRouter = ReturnType<typeof testRouter>;

let host: HTMLDivElement;
let reactRoot: Root;

// React holds work scheduled inside `act` until the scope closes, so the
// router can only finish a navigation between scopes.
async function settle(router: TestRouter) {
  do {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  } while (router.state.status !== "idle" || router.state.isLoading);
}

async function mount(
  count: number,
  { initial = "/thought/thought0", cachedOnly = false, rail = true } = {},
) {
  const rows = thoughts(count);
  const answer = { thoughts: rows, resurfacedId: null };
  backend.answers.clear();
  backend.answers.set("thoughts:hasResting", false);
  if (cachedOnly) {
    // The live answer has not arrived; the rows come from the kept copy.
    writeCached("user_test", "collection", { date: localDate(dayStart), answer });
  } else {
    backend.answers.set("thoughts:collection", answer);
  }
  const router = testRouter(initial, rail);
  await act(async () => reactRoot.render(<RouterProvider router={router} />));
  await settle(router);
  return router;
}

function rowLinks(): HTMLAnchorElement[] {
  return [...host.querySelectorAll<HTMLAnchorElement>('a[href^="/thought/"]')];
}

function currentRows(): string[] {
  return rowLinks()
    .filter((a) => a.getAttribute("aria-current") === "page")
    .map((a) => a.getAttribute("href") ?? "");
}

async function press(router: TestRouter, key: string) {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  await settle(router);
}

async function click(router: TestRouter, link: HTMLAnchorElement, init: MouseEventInit = {}) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  await act(async () => {
    link.dispatchEvent(event);
  });
  await settle(router);
  return event;
}

// Two counters, because a row can do per-navigation work two ways. `rowRenders`
// counts the row components themselves. `locationsBuilt` counts the router
// building a destination: every `<Link>` does that once each time the location
// changes, from its own subscription, without its memoized row re-rendering —
// which is how 500 rows of work per step went unseen.
const BUILDS_PER_NAVIGATION = 10; // the navigation itself and the rail's six place links

async function counting(router: TestRouter, step: () => Promise<unknown>) {
  const built = vi.spyOn(router, "buildLocation");
  vi.mocked(clip).mockClear();
  await step();
  const result = {
    rowRenders: vi.mocked(clip).mock.calls.length,
    locationsBuilt: built.mock.calls.length,
  };
  built.mockRestore();
  return result;
}

// Set before anything is mounted, so no page is listening for the change.
function setWidth(width: number) {
  type Viewport = { setViewport: (size: { width: number }) => void };
  (window as unknown as { happyDOM: Viewport }).happyDOM.setViewport({ width });
}

beforeEach(() => {
  setWidth(1280);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  backend.prewarmed.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  reactRoot = createRoot(host);
});

afterEach(async () => {
  await act(async () => reactRoot.unmount());
  host.remove();
});

describe("rail rows", () => {
  it("re-renders only the two rows involved when j moves to the next thought", async () => {
    const router = await mount(500);
    expect(rowLinks()).toHaveLength(500);
    expect(currentRows()).toEqual(["/thought/thought0"]);

    const step = await counting(router, () => press(router, "j"));

    expect(router.state.location.pathname).toBe("/thought/thought1");
    expect(currentRows()).toEqual(["/thought/thought1"]);
    expect(step.rowRenders).toBeLessThanOrEqual(3);
    expect(step.locationsBuilt).toBeLessThanOrEqual(BUILDS_PER_NAVIGATION);
  });

  it("does the same amount of router work for 500 rows as for 50", async () => {
    const small = await mount(50);
    const few = await counting(small, () => press(small, "j"));
    await act(async () => reactRoot.unmount());
    reactRoot = createRoot(host);
    const large = await mount(500);
    const many = await counting(large, () => press(large, "j"));

    expect(many).toEqual(few);
  });

  it("stays at two rows per step while j is held down", async () => {
    const router = await mount(500);
    const steps = 20;
    const held = await counting(router, async () => {
      for (let i = 0; i < steps; i++) await press(router, "j");
    });

    expect(router.state.location.pathname).toBe(`/thought/thought${steps}`);
    expect(currentRows()).toEqual([`/thought/thought${steps}`]);
    expect(held.rowRenders).toBeLessThanOrEqual(steps * 3);
    expect(held.locationsBuilt).toBeLessThanOrEqual(steps * BUILDS_PER_NAVIGATION);
  });

  it("opens a clicked row in place, keeping where it was opened from", async () => {
    const router = await mount(500, { initial: "/thought/thought0?from=held" });
    const target = rowLinks()[40];
    expect(target.getAttribute("href")).toBe("/thought/thought40?from=held");

    let event: MouseEvent | undefined;
    const step = await counting(router, async () => {
      event = await click(router, target);
    });

    expect(event?.defaultPrevented).toBe(true);
    expect(router.state.location.pathname).toBe("/thought/thought40");
    expect(router.state.location.search).toEqual({ from: "held" });
    expect(currentRows()).toEqual(["/thought/thought40?from=held"]);
    expect(step.rowRenders).toBeLessThanOrEqual(3);
    expect(step.locationsBuilt).toBeLessThanOrEqual(BUILDS_PER_NAVIGATION);
  });

  it("re-renders no row when the open thought's row is clicked again", async () => {
    const router = await mount(500);
    const step = await counting(router, () => click(router, rowLinks()[0]));

    expect(router.state.location.pathname).toBe("/thought/thought0");
    expect(currentRows()).toEqual(["/thought/thought0"]);
    expect(step.rowRenders).toBe(0);
  });

  it("leaves new-tab clicks to the browser", async () => {
    const router = await mount(50);
    const target = rowLinks()[5];
    expect(target.getAttribute("href")).toBe("/thought/thought5");

    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
      const event = await click(router, target, init);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(router.state.location.pathname).toBe("/thought/thought0");
  });

  it("warms a row's thought on hover, press and focus", async () => {
    await mount(50);
    const target = rowLinks()[7];
    for (const type of ["pointerenter", "pointerdown", "focus"]) {
      backend.prewarmed.length = 0;
      vi.setSystemTime(Date.now() + 60_000); // past the prewarm repeat window
      await act(async () => {
        // React listens for pointerenter as pointerover, and focus as focusin.
        const native = { pointerenter: "pointerover", focus: "focusin" }[type] ?? type;
        target.dispatchEvent(new Event(native, { bubbles: true }));
      });
      expect(backend.prewarmed, type).toContain("thought7");
    }
    vi.useRealTimers();
  });

  it("preloads the thought's route on hover, as the router's Link did", async () => {
    const router = await mount(50);
    const preloaded = vi.spyOn(router, "preloadRoute");
    const target = rowLinks()[9];
    const pause = (ms: number) =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      });
    const hover = (type: string) =>
      act(async () => {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body }));
      });

    // A pointer only passing over the row preloads nothing.
    await hover("mouseover");
    await hover("mouseout");
    await pause(80);
    expect(preloaded).not.toHaveBeenCalled();

    // One resting on it does, after the router's 50 ms intent delay.
    await hover("mouseover");
    await pause(80);
    expect(preloaded).toHaveBeenCalledTimes(1);
    expect(preloaded.mock.calls[0][0]).toMatchObject({
      to: "/thought/$thoughtId",
      params: { thoughtId: "thought9" },
    });

    await act(async () => {
      target.dispatchEvent(new Event("touchstart", { bubbles: true }));
    });
    expect(preloaded).toHaveBeenCalledTimes(2);
  });

  it("re-renders two rows when the rows are still the remembered copy", async () => {
    const router = await mount(500, { cachedOnly: true });
    expect(rowLinks()).toHaveLength(500);

    const step = await counting(router, () => press(router, "j"));

    expect(currentRows()).toEqual(["/thought/thought1"]);
    expect(step.rowRenders).toBeLessThanOrEqual(3);
    expect(step.locationsBuilt).toBeLessThanOrEqual(BUILDS_PER_NAVIGATION);
  });
});

describe("home list rows", () => {
  // Below the desktop breakpoint the home page lists the collection itself.
  beforeEach(() => setWidth(390));

  it("opens a tapped thought without rebuilding every row's link", async () => {
    const router = await mount(500, { initial: "/", rail: false });
    expect(rowLinks()).toHaveLength(500);
    const target = rowLinks()[40];
    expect(target.getAttribute("href")).toBe("/thought/thought40");

    const step = await counting(router, () => click(router, target));

    expect(router.state.location.pathname).toBe("/thought/thought40");
    expect(router.state.location.search).toEqual({});
    expect(step.locationsBuilt).toBeLessThanOrEqual(BUILDS_PER_NAVIGATION);
  });

  it("warms the thought and leaves new-tab clicks to the browser", async () => {
    const router = await mount(50, { initial: "/", rail: false });
    // A thought no earlier test warmed: repeats within 5 s are dropped.
    const target = rowLinks()[45];

    await act(async () => {
      target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(backend.prewarmed).toContain("thought45");

    const event = await click(router, target, { metaKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(router.state.location.pathname).toBe("/");
  });
});
