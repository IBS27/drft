// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route as HomeRoute } from "../../routes/index";
import { GROUP_LABEL, orderRows } from "./format";
import { Rail } from "./Rail";
import type { Collection } from "./useCollection";
import { edgeOf, firstRowCount, through } from "./useFirstRows";

// The collection the page and the rail are given, and a way to push to it.
const store = vi.hoisted(() => {
  let value: unknown;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: unknown) {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

// What ran in the same commit as the capture field (the page) or the
// wordmark (the rail): the moment the first paint is made of.
const first = vi.hoisted(() => ({ page: null as (() => void) | null, rail: null as (() => void) | null }));

vi.mock("./useCollection", () => ({
  useCollection: () =>
    useSyncExternalStore(store.subscribe, store.get) as Collection | undefined,
}));

vi.mock("./CaptureField", async (original) => {
  const real = await original<typeof import("./CaptureField")>();
  return {
    CaptureField: () => {
      useLayoutEffect(() => first.page?.(), []);
      return <real.CaptureField />;
    },
  };
});

vi.mock("../ui/Wordmark", async (original) => {
  const real = await original<typeof import("../ui/Wordmark")>();
  return {
    ...real,
    Wordmark: () => {
      useLayoutEffect(() => first.rail?.(), []);
      return <real.Wordmark />;
    },
  };
});

// The page under test is the narrow one; the rail carries the list on desktop.
vi.mock("../ui/useDesktop", () => ({ useDesktop: () => false }));

vi.mock("@clerk/clerk-react", () => ({
  useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "user_test" }),
}));

vi.mock("convex/react", () => {
  const mutation = Object.assign(() => Promise.resolve(null), {
    withOptimisticUpdate: () => mutation,
  });
  return {
    useConvex: () => ({ prewarmQuery: () => {} }),
    useConvexAuth: () => ({ isAuthenticated: true, isRefreshing: false, isLoading: false }),
    useMutation: () => mutation,
    useQuery: () => undefined,
  };
});

// The page's route file, without the generated tree it normally hangs off.
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: object) => ({ options }),
}));

type Row = Collection["thoughts"][number];

const NOW = Date.now();
const DAY = 86_400_000;
const id = (n: number) => `t${n}` as Id<"thoughts">;

// Newest first, as the server sends them: a few from today, a few from this
// week, the rest earlier — so all three headings are in play.
function collection(count: number, resurfaced: number | null = 12): Collection {
  const thoughts: Row[] = Array.from({ length: count }, (_, n) => ({
    _id: id(n),
    preview: `thought ${n}`,
    createdAt: n < 5 ? NOW - n : n < 20 ? NOW - 2 * DAY - n : NOW - 30 * DAY - n * 3_600_000,
    heldAt: n % 9 === 0 ? NOW : undefined,
  }));
  return { thoughts, resurfacedId: resurfaced === null ? null : id(resurfaced) } as Collection;
}

// What a list shows, top to bottom: headings and thought ids.
function drawn(scope: ParentNode, heading: string): string[] {
  return [...scope.querySelectorAll(`${heading}, a[href^="/thought/"]`)].map((el) =>
    el instanceof HTMLAnchorElement
      ? (el.getAttribute("href") ?? "").replace("/thought/", "")
      : `# ${el.textContent}`,
  );
}

// The same, worked out from the data alone — what one synchronous render of
// every row draws.
function expected(data: Collection, pinned: boolean): string[] {
  const todayStart = new Date(new Date(NOW).setHours(0, 0, 0, 0)).getTime();
  const ordered = orderRows(data.thoughts, data.resurfacedId, todayStart);
  return [
    ...(pinned && ordered.pinned ? [ordered.pinned._id] : []),
    ...ordered.groups.flatMap(({ group, rows }) => [
      `# ${GROUP_LABEL[group]}`,
      ...rows.map((row) => row._id),
    ]),
  ];
}

const rowsOf = (list: string[]) => list.filter((entry) => !entry.startsWith("#"));

let root: Root | undefined;
let host: HTMLElement | undefined;

function view(): HTMLElement {
  if (!host) throw new Error("nothing is mounted");
  return host;
}

function mount(start: string, shell: () => ReactNode) {
  const rootRoute = createRootRoute({ component: shell });
  const home = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: (HomeRoute as unknown as { options: { component: () => ReactNode } }).options
      .component,
  });
  const thought = createRoute({
    getParentRoute: () => rootRoute,
    path: "/thought/$thoughtId",
    component: () => <p data-thought />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([home, thought]),
    history: createMemoryHistory({ initialEntries: [start] }),
    scrollRestoration: true,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  root.render(<RouterProvider router={router} />);
  return router;
}

const page = () => view().querySelector("main") as HTMLElement;
const pageRows = () => drawn(page(), "h2");
const rail = () => view().querySelector('[aria-label="collection"]') as HTMLElement;
const railRows = () => drawn(rail(), "div.font-medium");

const LIMIT = firstRowCount(window.innerHeight);
// The page also draws the returned thought, above the groups.
const PAGE_FIRST = LIMIT + 1;

// A thought's page is open once the router has settled on it; only then does
// leaving it count as leaving it.
const opened = (router: ReturnType<typeof mount>) =>
  eventually(() => {
    expect(view().querySelector("[data-thought]")).not.toBeNull();
    expect(router.state.resolvedLocation?.pathname).toMatch(/^\/thought\//);
  });

// Development React on a simulated DOM takes its time over 500 rows.
vi.setConfig({ testTimeout: 30_000 });

function eventually(check: () => void) {
  return vi.waitFor(check, { timeout: 15_000, interval: 5 });
}

beforeEach(() => {
  first.page = null;
  first.rail = null;
  window.scrollTo(0, 0);
});

afterEach(() => {
  root?.unmount();
  host?.remove();
});

describe("edgeOf / through", () => {
  const groups = orderRows(collection(60, null).thoughts, null, NOW - DAY / 2).groups;

  it("puts nothing off when the list fits", () => {
    expect(edgeOf(groups, 60)).toBeNull();
    expect(edgeOf(groups, 200)).toBeNull();
    expect(edgeOf([], 30)).toBeNull();
  });

  it("cuts after exactly the first rows, across groups", () => {
    for (const count of [1, 5, 6, 20, 59]) {
      const edge = edgeOf(groups, count);
      expect(edge).toBe(id(count - 1));
      const cut = through(groups, edge as string);
      expect(cut.flatMap((g) => g.rows.map((row) => row._id))).toEqual(
        Array.from({ length: count }, (_, n) => id(n)),
      );
      expect(cut.every((g) => g.rows.length > 0)).toBe(true);
    }
  });

  it("shows everything if the edge row has gone", () => {
    expect(through(groups, "gone")).toBe(groups);
  });
});

describe("home list", () => {
  it("first commit holds the capture field and only the rows that fit; then all 500, as one render would draw them", async () => {
    const data = collection(500);
    store.set(data);
    let atFirst: string[] | null = null;
    let fieldThere = false;
    first.page = () => {
      atFirst = pageRows();
      fieldThere = page().querySelector("textarea") !== null;
    };
    mount("/", () => <Outlet />);

    await eventually(() => expect(atFirst).not.toBeNull());
    const all = expected(data, true);
    expect(fieldThere).toBe(true);
    expect(rowsOf(atFirst!).length).toBe(PAGE_FIRST);
    expect(PAGE_FIRST).toBeLessThan(60);
    // The first rows are the top of the full list, headings included.
    expect(atFirst).toEqual(all.slice(0, atFirst!.length));

    await eventually(() => expect(rowsOf(pageRows()).length).toBe(500));
    expect(pageRows()).toEqual(all);
  });

  it("a short list is drawn whole in the first commit", async () => {
    const data = collection(LIMIT, 3);
    store.set(data);
    let atFirst: string[] | null = null;
    first.page = () => {
      atFirst = pageRows();
    };
    mount("/", () => <Outlet />);
    await eventually(() => expect(atFirst).not.toBeNull());
    expect(atFirst).toEqual(expected(data, true));
  });

  it("a thought kept while the rest are mounting adds a row and takes none away", async () => {
    const data = collection(500);
    store.set(data);
    const kept: Collection = {
      ...data,
      thoughts: [
        { _id: id(9000), preview: "just kept", createdAt: NOW + 1, heldAt: undefined } as Row,
        ...data.thoughts,
      ],
    };
    let before: string[] | null = null;
    let after: string[] | null = null;
    first.page = () => {
      before = pageRows();
      queueMicrotask(() => {
        flushSync(() => store.set(kept));
        after = pageRows();
      });
    };
    mount("/", () => <Outlet />);

    await eventually(() => expect(after).not.toBeNull());
    expect(rowsOf(before!).length).toBe(PAGE_FIRST);
    // Still mid-way: the new row on top, every row that was there still there.
    expect(rowsOf(after!).length).toBe(PAGE_FIRST + 1);
    expect(after).toEqual(expected(kept, true).slice(0, after!.length));
    for (const row of rowsOf(before!)) expect(after).toContain(row);

    await eventually(() => expect(rowsOf(pageRows()).length).toBe(501));
    expect(pageRows()).toEqual(expected(kept, true));
    expect(new Set(rowsOf(pageRows())).size).toBe(501);
  });

  it("a row that leaves mid-way drops or doubles nothing", async () => {
    const data = collection(500);
    store.set(data);
    // The edge row itself is set down: the worst one to lose.
    const edge = rowsOf(expected(data, false))[LIMIT - 1];
    const fewer: Collection = { ...data, thoughts: data.thoughts.filter((t) => t._id !== edge) };
    let after: string[] | null = null;
    first.page = () =>
      queueMicrotask(() => {
        flushSync(() => store.set(fewer));
        after = pageRows();
      });
    mount("/", () => <Outlet />);

    await eventually(() => expect(after).not.toBeNull());
    // With its edge gone the list stops waiting and draws everything.
    expect(rowsOf(after!).length).toBe(499);
    expect(pageRows()).toEqual(expected(fewer, true));
  });

  it("coming back to a scrolled list mounts every row before the router scrolls", async () => {
    const data = collection(500);
    store.set(data);
    const router = mount("/", () => <Outlet />);
    await eventually(() => {
      expect(rowsOf(pageRows()).length).toBe(500);
      expect(router.state.resolvedLocation?.pathname).toBe("/");
    });
    const settled = page().querySelector("section:last-of-type")!.innerHTML;

    // Scroll deep, open a thought, come back.
    window.scrollTo(0, 9000);
    document.dispatchEvent(new Event("scroll"));
    await router.navigate({ to: "/thought/$thoughtId", params: { thoughtId: id(300) } });
    await opened(router);
    window.scrollTo(0, 0);

    let atFirst: string[] | null = null;
    let htmlAtFirst = "";
    first.page = () => {
      atFirst = pageRows();
      htmlAtFirst = page().querySelector("section:last-of-type")!.innerHTML;
    };
    const rowsWhenScrolled: number[] = [];
    const scrollTo = vi.spyOn(globalThis, "scrollTo").mockImplementation(((options: ScrollToOptions) => {
      if (options.top === 9000) rowsWhenScrolled.push(rowsOf(pageRows()).length);
    }) as typeof window.scrollTo);
    router.history.back();

    await eventually(() => expect(rowsWhenScrolled.length).toBeGreaterThan(0)).finally(() =>
      scrollTo.mockRestore(),
    );
    expect(rowsOf(atFirst!).length).toBe(500);
    expect(rowsWhenScrolled).toEqual([500]);
    // One synchronous render of everything is what the deferred one ends as.
    expect(htmlAtFirst).toBe(settled);
  });

  it("opening a thought mid-way and coming back ends on the full list", async () => {
    const data = collection(500);
    store.set(data);
    let firsts = 0;
    let leftWith = -1;
    const counts: number[] = [];
    first.page = () => {
      firsts += 1;
      counts.push(rowsOf(pageRows()).length);
      if (firsts > 1) return;
      // Leave straight after the first commit, before the rest has mounted.
      queueMicrotask(() => {
        leftWith = rowsOf(pageRows()).length;
        void router.navigate({ to: "/thought/$thoughtId", params: { thoughtId: id(2) } });
      });
    };
    const router = mount("/", () => <Outlet />);
    await opened(router);
    expect(leftWith).toBe(PAGE_FIRST);
    router.history.back();

    await eventually(() => expect(firsts).toBe(2));
    // Nothing was scrolled, so the return is a first-rows mount again.
    expect(counts).toEqual([PAGE_FIRST, PAGE_FIRST]);
    await eventually(() => expect(rowsOf(pageRows()).length).toBe(500));
    expect(pageRows()).toEqual(expected(data, true));
  });
});

describe("rail", () => {
  const press = (key: string) =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));

  it("first commit holds the rows that fit; j steps to a row not mounted yet; then all 500", async () => {
    const data = collection(500);
    store.set(data);
    // Rail order: the returned thought, then the groups.
    const order = rowsOf(expected(data, true));
    const edge = order[LIMIT]; // pinned + LIMIT rows are drawn; this is the last
    const next = order[LIMIT + 1];
    let atFirst: string[] | null = null;
    let nextMounted: boolean | null = null;
    const router = mount(`/thought/${edge}`, () => (
      <>
        <Rail />
        <Outlet />
      </>
    ));
    first.rail = () => {
      atFirst = railRows();
      queueMicrotask(() => {
        flushSync(() => {}); // attach the key listeners
        nextMounted = rail().querySelector(`a[href="/thought/${next}"]`) !== null;
        press("j");
      });
    };

    await eventually(() => expect(nextMounted).not.toBeNull());
    const all = expected(data, true);
    expect(rowsOf(atFirst!).length).toBe(LIMIT + 1);
    expect(atFirst).toEqual(all.slice(0, atFirst!.length));
    expect(rowsOf(atFirst!).at(-1)).toBe(edge);
    expect(nextMounted).toBe(false);
    await eventually(() => expect(router.state.location.pathname).toBe(`/thought/${next}`));

    await eventually(() => expect(rowsOf(railRows()).length).toBe(500));
    expect(railRows()).toEqual(all);

    // And the whole walk, both ways, is the full order.
    press("k");
    await eventually(() => expect(router.state.location.pathname).toBe(`/thought/${edge}`));
    await router.navigate({ to: "/thought/$thoughtId", params: { thoughtId: order[498] } });
    press("j");
    await eventually(() => expect(router.state.location.pathname).toBe(`/thought/${order[499]}`));
    press("j");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(router.state.location.pathname).toBe(`/thought/${order[499]}`);
  });

  it("Find opened mid-way shows results, and closing it shows every row", async () => {
    const data = collection(500);
    store.set(data);
    let opened = false;
    mount("/thought/t0", () => (
      <>
        <Rail />
        <Outlet />
      </>
    ));
    first.rail = () =>
      queueMicrotask(() => {
        flushSync(() => {});
        flushSync(() => press("/"));
        opened = view().querySelector('input[role="combobox"]') !== null;
      });

    await eventually(() => expect(opened).toBe(true));
    press("Escape");
    await eventually(() => expect(view().querySelector('input[role="combobox"]')).toBeNull());
    await eventually(() => expect(rowsOf(railRows()).length).toBe(500));
    expect(railRows()).toEqual(expected(data, true));
  });
});
