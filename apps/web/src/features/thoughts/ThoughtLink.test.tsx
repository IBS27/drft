import type { Id } from "@drft/backend/convex/_generated/dataModel";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  RouterContextProvider,
} from "@tanstack/react-router";
import type { MouseEvent, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { openThought, type ThoughtSearch } from "./openThought";
import { ThoughtLink } from "./ThoughtLink";

function setup() {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/thought/$thoughtId" }),
    ]),
    // The current page's own search must not leak into the rows' hrefs.
    history: createMemoryHistory({ initialEntries: ["/thought/open?from=held#x"] }),
  });
  const hrefOf = (link: ReactNode) =>
    renderToStaticMarkup(
      <RouterContextProvider router={router}>{link}</RouterContextProvider>,
    ).match(/href="([^"]*)"/)?.[1];
  return { router, hrefOf };
}

const HELD: ThoughtSearch = { from: "held" };
const HOME: ThoughtSearch = {};

describe("ThoughtLink href", () => {
  it.each([
    ["k17abc", HOME, "/thought/k17abc"],
    ["k17abc", HELD, "/thought/k17abc?from=held"],
    ["k17abc", undefined, "/thought/k17abc"],
    ["a b/c?d#e%é", HELD, undefined],
  ])("matches <Link> for %s %o", (thoughtId, search, expected) => {
    const { hrefOf } = setup();
    const href = hrefOf(
      <ThoughtLink params={{ thoughtId: thoughtId as Id<"thoughts"> }} search={search} />,
    );
    expect(href).toBe(
      hrefOf(<Link to="/thought/$thoughtId" params={{ thoughtId }} search={search} />),
    );
    expect(href).toBeTruthy();
    if (expected) expect(href).toBe(expected);
  });
});

describe("openThought", () => {
  function click(init: Partial<MouseEvent> = {}, target: string | null = null) {
    const { router } = setup();
    const navigate = vi.spyOn(router, "navigate").mockResolvedValue();
    const preventDefault = vi.fn();
    const event = {
      button: 0,
      defaultPrevented: false,
      currentTarget: { getAttribute: () => target },
      preventDefault,
      ...init,
    } as unknown as MouseEvent<HTMLAnchorElement>;
    openThought(event, router, "k17abc" as Id<"thoughts">, HELD);
    return { navigate, preventDefault };
  }

  it("opens a plain click in place", () => {
    for (const target of [null, "_self"]) {
      const { navigate, preventDefault } = click({}, target);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(navigate).toHaveBeenCalledExactlyOnceWith({
        to: "/thought/$thoughtId",
        params: { thoughtId: "k17abc" },
        search: HELD,
      });
    }
  });

  it.each([
    ["cmd", { metaKey: true }, null],
    ["ctrl", { ctrlKey: true }, null],
    ["shift", { shiftKey: true }, null],
    ["alt", { altKey: true }, null],
    ["middle button", { button: 1 }, null],
    ["another target", {}, "_blank"],
    ["an already handled event", { defaultPrevented: true }, null],
  ])("leaves %s to the browser", (_name, init, target) => {
    const { navigate, preventDefault } = click(init, target);
    expect(navigate).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
