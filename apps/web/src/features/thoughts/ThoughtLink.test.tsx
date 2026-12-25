// @vitest-environment happy-dom
// @vitest-environment-options { "settings": { "navigation": { "disableMainFrameNavigation": true, "disableChildPageNavigation": true } } }
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThoughtSearch } from "./openThought";
import { ThoughtLink } from "./ThoughtLink";

// ThoughtLink stands in for the router's <Link>. Each test runs the same
// steps on both and expects the same record, so a router upgrade that changes
// what <Link> does fails here.

type LinkProps = {
  params: { thoughtId: Id<"thoughts"> };
  search?: ThoughtSearch;
  target?: string;
  children?: ReactNode;
};
type Kind = (props: LinkProps) => ReactNode;
const RouterLink: Kind = (props) => <Link to="/thought/$thoughtId" {...props} />;
const Ours: Kind = (props) => <ThoughtLink {...props} />;

type Options = {
  basepath?: string;
  defaultPreload?: "intent" | false;
  defaultPreloadDelay?: number;
  defaultViewTransition?: boolean;
};
// As main.tsx sets the router up, then options it could take on later.
const OPTIONS: [string, Options][] = [
  ["the app's options", {}],
  ["a basepath", { basepath: "/app" }],
  ["preload off", { defaultPreload: false }],
  ["another preload delay", { defaultPreloadDelay: 200 }],
  ["view transitions", { defaultViewTransition: true }],
];

const id = (value: string) => value as Id<"thoughts">;
const LINKS: LinkProps[] = [
  { params: { thoughtId: id("plain") } },
  { params: { thoughtId: id("home") }, search: {} },
  { params: { thoughtId: id("held") }, search: { from: "held" } },
  { params: { thoughtId: id("a b/c?d#e%é") }, search: { from: "held" } },
  { params: { thoughtId: id("blank") }, target: "_blank" },
  { params: { thoughtId: id("self") }, target: "_self" },
];

let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(Kind: Kind, options: Options) {
  const root = createRootRoute({
    component: () => (
      <>
        {LINKS.map((props) => (
          <Kind key={props.params.thoughtId} {...props}>
            <span>open</span>
          </Kind>
        ))}
        <Outlet />
      </>
    ),
  });
  // The open page has its own search and hash; neither may leak into a row.
  const start = `${options.basepath ?? ""}/thought/open?from=held#notes`;
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/thought/$thoughtId",
        validateSearch: (search: Record<string, unknown>): ThoughtSearch =>
          search.from === "held" ? { from: "held" } : {},
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [start] }),
    scrollRestoration: true,
    defaultPreload: "intent",
    ...options,
  });
  const host = document.body.appendChild(document.createElement("div"));
  const reactRoot = createRoot(host);
  await act(async () => reactRoot.render(<RouterProvider router={router} />));
  await rest(500);
  cleanup = async () => {
    await act(async () => reactRoot.unmount());
    host.remove();
  };
  const row = (n: number) => host.querySelectorAll("a")[n];
  return { router, row, rows: () => [...host.querySelectorAll("a")] };
}

const rest = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function both(steps: (kind: Kind) => Promise<unknown>) {
  const theirs = await steps(RouterLink);
  await cleanup?.();
  const ours = await steps(Ours);
  expect(ours).toEqual(theirs);
  return ours;
}

it.each(OPTIONS)("renders the anchor <Link> does, with %s", async (_name, options) => {
  // The caller marks the current row, and nothing styles <Link>'s other
  // marks for it.
  const marks = ["class", "data-status", "aria-current", "data-transitioning"];
  await both(async (Kind) => {
    const { router, rows } = await mount(Kind, options);
    const read = () =>
      rows().map((a) =>
        [...a.attributes]
          .filter(({ name }) => !marks.includes(name))
          .map(({ name, value }) => `${name}=${value}`)
          .sort(),
      );
    const before = read();
    expect(before.flat()).toContain(`href=${options.basepath ?? ""}/thought/held?from=held`);
    await act(() => router.navigate({ to: "/thought/$thoughtId", params: { thoughtId: "other" }, hash: "x" }));
    return [before, read()];
  });
});

const CLICKS: [string, number, MouseEventInit][] = [
  ["a click", 2, { detail: 1 }],
  ["a click on an id that needs encoding", 3, { detail: 1 }],
  // What a browser sends when Enter is pressed on a focused anchor.
  ["Enter", 1, { detail: 0 }],
  ["cmd-Enter", 1, { detail: 0, metaKey: true }],
  ["cmd-click", 2, { metaKey: true }],
  ["ctrl-click", 2, { ctrlKey: true }],
  ["shift-click", 2, { shiftKey: true }],
  ["alt-click", 2, { altKey: true }],
  ["middle click", 2, { button: 1 }],
  ["right click", 2, { button: 2 }],
  ["target=_blank", 4, {}],
  ["target=_self", 5, {}],
];

it.each(OPTIONS)("answers every kind of click as <Link> does, with %s", async (_name, options) => {
  const record = await both(async (Kind) => {
    const out: Record<string, unknown> = {};
    for (const [name, n, init] of CLICKS) {
      const { router, row } = await mount(Kind, options);
      const start = router.state.location.href;
      const commits: unknown[] = [];
      router.history.subscribe(({ action }) => commits.push(action));
      const transition = vi.fn();
      router.startViewTransition = (update) => {
        transition(router.shouldViewTransition ?? router.options.defaultViewTransition);
        void update();
      };
      const commit = vi.spyOn(router, "commitLocation");
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
      await act(async () => void row(n).querySelector("span")!.dispatchEvent(event));
      await rest(100);
      const { href, hash, search, state } = router.state.location;
      out[name] = {
        leftToBrowser: !event.defaultPrevented,
        opened: href !== start,
        href,
        hash,
        search,
        state: Object.keys(state).sort(),
        commits,
        transitions: transition.mock.calls,
        // What decides scroll restoration, hash scrolling and blocking.
        committed: commit.mock.calls.map(([next]) => [
          next?.replace ?? false,
          next?.resetScroll ?? true,
          next?.hashScrollIntoView ?? true,
          next?.viewTransition,
          next?.ignoreBlocker ?? false,
        ]),
      };
      await cleanup?.();
    }
    return out;
  });
  const opened = Object.entries(record as Record<string, { opened: boolean; leftToBrowser: boolean }>)
    .filter(([, r]) => r.opened && !r.leftToBrowser)
    .map(([name]) => name);
  expect(opened).toEqual(["a click", "a click on an id that needs encoding", "Enter", "target=_self"]);
});

it("leaves a click another handler took", async () => {
  await both(async (Kind) => {
    const { router, row } = await mount(Kind, {});
    const take = (e: Event) => e.preventDefault();
    window.addEventListener("click", take, true);
    await act(async () => row(2).click());
    window.removeEventListener("click", take, true);
    await rest(100);
    expect(router.state.location.pathname).toBe("/thought/open");
    return router.state.location.href;
  });
});

it.each(OPTIONS)("preloads on the same signs of intent as <Link>, with %s", async (_name, options) => {
  await both(async (Kind) => {
    const { router, row } = await mount(Kind, options);
    const preload = vi.spyOn(router, "preloadRoute");
    const log: unknown[] = [];
    const note = async (step: string, ms: number) => {
      await rest(ms);
      log.push([step, ms, preload.mock.calls.map(([o]) => [o.to, o.params, o.search])]);
    };
    const over = (from: Element, to: Element) =>
      act(() => {
        from.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: to }));
        to.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: from }));
      });
    await over(document.body, row(1));
    await note("enter", 40);
    await note("enter", 20);
    await note("enter", 300);
    await over(row(1), row(2));
    await over(row(2), row(3));
    await note("sweep", 300);
    await over(row(3), row(1));
    await over(row(1), document.body);
    await note("pass over", 300);
    await act(() => row(1).focus());
    await act(() => row(1).blur());
    await note("focus and blur", 300);
    await act(() => row(2).focus());
    await note("focus", 300);
    await act(() => void row(3).dispatchEvent(new Event("touchstart", { bubbles: true })));
    await note("touch", 0);
    return log;
  });
});
