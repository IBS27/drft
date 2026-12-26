// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  useRouterState,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Rail } from "./Rail";

const ROWS = 30;
const answers = vi.hoisted(() => new Map<string, unknown>());

vi.mock("convex/react", async () => {
  const { getFunctionName } = await import("convex/server");
  type Query = Parameters<typeof getFunctionName>[0];
  const mutation = Object.assign(() => Promise.resolve(null), {
    withOptimisticUpdate: () => mutation,
  });
  const client = { prewarmQuery: () => {} };
  return {
    useConvex: () => client,
    useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
    useMutation: () => mutation,
    useQuery: (query: Query, args: unknown) =>
      args === "skip" ? undefined : answers.get(getFunctionName(query)),
  };
});
vi.mock("./useCollection", () => ({ useCollection: () => answers.get("collection") }));
vi.mock("@clerk/clerk-react", () => ({
  useAuth: () => ({ isLoaded: true, userId: "user_test" }),
}));

let host: HTMLDivElement;
let unmount: () => Promise<void>;
// Thoughts whose page is still loading, or whose loading fails.
const pages = new Map<string, Promise<void>>();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  pages.clear();
  const row = (_: unknown, i: number) => ({
    _id: `t${i}`,
    preview: `thought ${i}`,
    createdAt: Date.now() - i * 40_000_000,
  });
  answers.set("collection", { thoughts: Array.from({ length: ROWS }, row), resurfacedId: null });
  answers.set("thoughts:hasResting", true);
  answers.set("thoughts:resting", [{ _id: "resting", preview: "resting", createdAt: 1, restedAt: 1 }]);
  answers.set("search:thoughts", [{ _id: "t7", text: "thought 7", status: "open", createdAt: 1 }]);
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(start: string) {
  // Beside the rail, a <Link> per row: what each row used to be.
  function Reference() {
    const from = useRouterState({ select: (s) => s.location.search.from });
    return (
      <div id="links">
        {Array.from({ length: ROWS }, (_, i) => (
          <Link key={i} to="/thought/$thoughtId" params={{ thoughtId: `t${i}` }} search={{ from }} />
        ))}
      </div>
    );
  }
  const root = createRootRoute({
    component: () => (
      <>
        <Rail />
        <Reference />
        <Outlet />
      </>
    ),
  });
  const page = (path: string) => createRoute({ getParentRoute: () => root, path });
  const router = createRouter({
    routeTree: root.addChildren([
      page("/"),
      page("/held"),
      createRoute({
        getParentRoute: () => root,
        path: "/thought/$thoughtId",
        validateSearch: (search: Record<string, unknown>): { from?: "held" } =>
          search.from === "held" ? { from: "held" } : {},
        loader: ({ params }) => pages.get(params.thoughtId),
        errorComponent: () => "not here",
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [start] }),
    defaultPendingMs: 0,
    defaultPreload: false,
  });
  host = document.body.appendChild(document.createElement("div"));
  const reactRoot = createRoot(host);
  unmount = async () => {
    await act(async () => reactRoot.unmount());
    host.remove();
  };
  await act(async () => reactRoot.render(<RouterProvider router={router} />));
  await settle();
  return router;
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const row = (id: string) => host.querySelector<HTMLAnchorElement>(`nav a[href^="/thought/${id}"]`)!;
const current = (scope: string) =>
  [...host.querySelectorAll(`${scope} a[href^="/thought/"][aria-current="page"]`)].map((a) =>
    a.getAttribute("href"),
  );
const press = async (key: string, target: EventTarget = document.body) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => void target.dispatchEvent(event));
  await settle();
  return event;
};
const click = async (el: HTMLElement) => {
  await act(async () => el.click());
  await settle();
};
// Once nothing is loading, one row is marked, and it is the one <Link> marks.
const expectCurrent = (...hrefs: string[]) => {
  expect(current("nav")).toEqual(hrefs);
  expect(current("#links")).toEqual(hrefs);
};

it("marks the row <Link> would after clicks, j/k, back, forward and leaving", async () => {
  const router = await mount("/thought/t0");
  expectCurrent("/thought/t0");
  await click(row("t3"));
  expectCurrent("/thought/t3");
  await press("j");
  expectCurrent("/thought/t4");
  await act(async () => router.history.back());
  await settle();
  expectCurrent("/thought/t3");
  await act(async () => router.history.go(-1));
  await settle();
  expectCurrent("/thought/t0");
  await act(async () => router.history.go(2));
  await settle();
  expectCurrent("/thought/t4");
  await act(async () => void router.navigate({ to: "/held" }));
  await settle();
  expectCurrent();
});

it("marks the row for a thought opened from Held, and carries that on", async () => {
  const router = await mount("/held");
  await act(async () =>
    void router.navigate({
      to: "/thought/$thoughtId",
      params: { thoughtId: "t2" },
      search: { from: "held" },
    }),
  );
  await settle();
  expectCurrent("/thought/t2?from=held");
  await click(row("t5"));
  expectCurrent("/thought/t5?from=held");
});

it("keeps the mark on the open thought while the next one loads", async () => {
  await mount("/thought/t0");
  let arrive = () => {};
  pages.set("t1", new Promise((resolve) => (arrive = resolve)));
  pages.set("t2", new Promise(() => {}));
  await click(row("t1"));
  expect(current("nav")).toEqual(["/thought/t0"]);
  await act(async () => arrive());
  await settle();
  expectCurrent("/thought/t1");
  // Overtaken: t2 never arrives and t3 is opened instead.
  await click(row("t2"));
  expect(current("nav")).toEqual(["/thought/t1"]);
  await click(row("t3"));
  expectCurrent("/thought/t3");
});

it("marks the row of a thought that failed to load, then the next", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await mount("/thought/t0");
  const failed = Promise.reject(new Error("offline"));
  failed.catch(() => {});
  pages.set("t1", failed);
  await click(row("t1"));
  expect(host.textContent).toContain("not here");
  expectCurrent("/thought/t1");
  await click(row("t2"));
  expectCurrent("/thought/t2");
});

it("leaves Enter on a focused row to the browser", async () => {
  await mount("/thought/t0");
  await act(async () => row("t4").focus());
  expect(document.activeElement).toBe(row("t4"));
  expect((await press("Enter", row("t4"))).defaultPrevented).toBe(false);
});

it("hides the rows while finding and gives the same ones back", async () => {
  const router = await mount("/thought/t0");
  await click(host.querySelector<HTMLElement>('[aria-controls="rail-resting-thoughts"]')!);
  const rows = () => [...host.querySelectorAll<HTMLElement>('nav [role="region"] a')];
  const before = rows();
  expect(before).toHaveLength(ROWS + 1);
  const scroller = host.querySelector('nav [role="region"]')!;
  const type = async (value: string) => {
    const input = host.querySelector<HTMLInputElement>('nav input[role="combobox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 120)));
  };
  const reachable = () => rows().filter((a) => !a.closest("[hidden]")).length;

  await press("/");
  expect(reachable()).toBe(ROWS + 1); // nothing typed yet
  for (const end of ["clear", "Escape", "open"]) {
    if (end !== "clear") await press("/");
    await type("thought");
    expect(reachable()).toBe(0);
    // Only the results are left to give the scroller its height.
    expect([...scroller.children].filter((el) => !el.hasAttribute("hidden"))).toHaveLength(1);
    const ids = [...document.querySelectorAll("[id]")].map((el) => el.id);
    expect(new Set(ids).size).toBe(ids.length);
    if (end === "clear") await type("");
    if (end === "open") await click(host.querySelector<HTMLElement>('nav [role="option"]')!);
    if (end !== "open") await press("Escape", host.querySelector("nav input")!);
    expect(reachable()).toBe(ROWS + 1);
      expect(rows().every((a, i) => a === before[i])).toBe(true);
  }
  expect(router.state.location.pathname).toBe("/thought/t7");
  expectCurrent("/thought/t7");
  await press("j");
  expectCurrent("/thought/t8");
});
