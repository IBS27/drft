// @vitest-environment happy-dom
import { getFunctionName, type FunctionReference } from "convex/server";
import { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCachedQueries } from "./useCachedQuery";

// The thought page, with the three things it waits on in the test's hands:
// Clerk (who is signed in), Convex's session, and the live answers. The
// remembered collection is the real one, read from this DOM's localStorage
// through the real helpers.
const world = vi.hoisted(() => ({
  thoughtId: "t_short",
  clerk: { isLoaded: false, userId: null as string | null },
  convexAuthenticated: false,
  answers: {} as Record<string, unknown>,
  asked: [] as string[],
}));

vi.mock("@clerk/clerk-react", () => ({
  useAuth: () => world.clerk,
}));

vi.mock("convex/react", () => {
  const mutation = () => {
    const run = Object.assign(() => Promise.resolve(null), {
      withOptimisticUpdate: () => run,
    });
    return run;
  };
  return {
    useConvexAuth: () => ({
      isAuthenticated: world.convexAuthenticated,
      isLoading: !world.convexAuthenticated,
    }),
    useConvex: () => ({ prewarmQuery: () => {} }),
    useMutation: mutation,
    useQuery: (query: FunctionReference<"query">, args: unknown) => {
      if (args === "skip") return undefined;
      const name = getFunctionName(query);
      world.asked.push(name);
      return world.answers[name];
    },
  };
});

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: object) => ({
    options,
    useParams: () => ({ thoughtId: world.thoughtId }),
    useSearch: () => ({}),
  }),
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => () => Promise.resolve(),
}));

import { Route } from "../../routes/thought.$thoughtId";

const ThoughtView = Route.options.component as ComponentType;

const A = "user_a";
const B = "user_b";
const SHORT = "A short thought, the whole of it.";
const LONG_FIRST_LINE = "Only the first line of a longer thought";
const CREATED = new Date(2026, 5, 14, 9, 41).getTime();

type Row = { _id: string; preview: string; createdAt: number; whole?: boolean };

function remember(userId: string, rows: Row[]) {
  window.localStorage.setItem(
    `drft:query:v1:${userId}:collection`,
    JSON.stringify({
      date: "2026-06-14",
      answer: { thoughts: rows, resurfacedId: null },
    }),
  );
}

const ROWS: Row[] = [
  { _id: "t_short", preview: SHORT, createdAt: CREATED, whole: true },
  { _id: "t_long", preview: LONG_FIRST_LINE, createdAt: CREATED },
];

function liveView(text: string, extra: Record<string, unknown> = {}) {
  return {
    _id: world.thoughtId,
    text,
    createdAt: CREATED,
    status: "open",
    connections: [],
    ...extra,
  };
}

let root: Root;
let host: HTMLDivElement;

function render() {
  act(() => root.render(<ThoughtView />));
}

const h1 = () => host.querySelector("h1");
const skeleton = () => host.querySelector('[aria-label="loading thought"]');
const buttons = () =>
  [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  clearCachedQueries();
  window.localStorage.clear();
  world.thoughtId = "t_short";
  world.clerk = { isLoaded: false, userId: null };
  world.convexAuthenticated = false;
  world.answers = {};
  world.asked = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

// A returning visitor on a cold open: Clerk hasn't loaded, Convex has no
// session, and the browser remembers who was here and their rows.
function returningVisitor(userId = A, rows = ROWS) {
  window.localStorage.setItem("drft:auth-seen", userId);
  remember(userId, rows);
}

function signedIn(userId = A) {
  world.clerk = { isLoaded: true, userId };
  world.convexAuthenticated = true;
}

describe("the thought page before the live answer", () => {
  it("(a) opens on the words when the remembered row is the whole thought", () => {
    returningVisitor();
    render();

    expect(h1()?.textContent).toBe(SHORT);
    expect(skeleton()).toBeNull();
    // Its date, from the row, where the header's placeholder bar would be.
    expect(host.querySelector("header")?.textContent).toContain("14 Jun");
    // Nothing was asked of the server, and nothing can be acted on yet.
    expect(world.asked).toEqual([]);
    expect(buttons()).toEqual([]);
    expect(host.querySelector("textarea")).toBeNull();
    expect(host.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
    expect(host.textContent).not.toContain("isn't here");
  });

  it("(b) waits when the remembered row is only part of the thought", () => {
    world.thoughtId = "t_long";
    returningVisitor();
    render();

    expect(skeleton()).not.toBeNull();
    expect(h1()).toBeNull();
    expect(host.textContent).not.toContain(LONG_FIRST_LINE);
  });

  it("(b) waits on a row remembered from a backend that doesn't mark rows", () => {
    // The same short thought, as a backend from before `whole` sent it.
    returningVisitor(A, [{ _id: "t_short", preview: SHORT, createdAt: CREATED }]);
    render();

    expect(skeleton()).not.toBeNull();
    expect(host.textContent).not.toContain(SHORT);
  });

  it("(c) waits when nothing is remembered for this thought", () => {
    world.thoughtId = "t_older_than_the_page";
    returningVisitor();
    render();
    expect(skeleton()).not.toBeNull();
    expect(h1()).toBeNull();
  });

  it("(c) waits on a first visit, with no cache at all", () => {
    render();
    expect(skeleton()).not.toBeNull();
    expect(h1()).toBeNull();
  });

  it("(d) keeps the same heading when the live answer lands, and the controls join it", () => {
    returningVisitor();
    render();
    const before = h1();
    const classes = before?.className;
    expect(before?.textContent).toBe(SHORT);

    signedIn();
    world.answers = {
      "thoughts:view": liveView(SHORT, { lastReturnedAt: CREATED }),
      "thoughts:notes": "",
    };
    render();

    // The same element, not a new one with the same words: nothing remounts.
    expect(h1()).toBe(before);
    expect(h1()?.textContent).toBe(SHORT);
    expect(h1()?.className).toBe(classes);
    expect(buttons()).toEqual(expect.arrayContaining(["Hold", "Let it rest"]));
    expect(host.textContent).toContain("Returned");
    expect(host.querySelector("section")?.hasAttribute("aria-busy")).toBe(false);
    expect(host.querySelector(".animate-pulse")).toBeNull();
  });

  it("(d) lets the live words win if they differ from the remembered ones", () => {
    returningVisitor();
    render();
    expect(h1()?.textContent).toBe(SHORT);

    signedIn();
    const live = "The words as the server has them now.";
    world.answers = { "thoughts:view": liveView(live), "thoughts:notes": "" };
    render();

    expect(h1()?.textContent).toBe(live);
    expect(host.textContent).not.toContain(SHORT);
  });

  it("(e) says the thought isn't here once the live answer says so", () => {
    returningVisitor();
    render();
    expect(h1()?.textContent).toBe(SHORT);

    signedIn();
    world.answers = { "thoughts:view": null };
    render();

    expect(host.textContent).toContain("This thought isn't here.");
    expect(h1()).toBeNull();
    expect(host.textContent).not.toContain(SHORT);
  });

  it("(f) shows nothing remembered once Clerk says nobody is signed in", () => {
    returningVisitor();
    world.clerk = { isLoaded: true, userId: null };
    render();
    expect(skeleton()).not.toBeNull();
    expect(host.textContent).not.toContain(SHORT);
  });

  it("(f) shows nothing of another user's remembered rows", () => {
    // A's rows are still in storage; the browser last belonged to B.
    remember(A, ROWS);
    window.localStorage.setItem("drft:auth-seen", B);
    render();
    expect(skeleton()).not.toBeNull();
    expect(host.textContent).not.toContain(SHORT);

    // And once Clerk has loaded as B, still nothing of A's.
    world.clerk = { isLoaded: true, userId: B };
    render();
    expect(skeleton()).not.toBeNull();
    expect(host.textContent).not.toContain(SHORT);
  });

  it("(f) shows nothing when the browser remembers rows but not whose they are", () => {
    remember(A, ROWS);
    render();
    expect(skeleton()).not.toBeNull();
    expect(host.textContent).not.toContain(SHORT);
  });

  it("stays as it is, saying nothing false, while the live answer never comes", () => {
    // Offline cold open: Clerk never loads, Convex never authenticates.
    returningVisitor();
    render();
    render();
    render();

    expect(h1()?.textContent).toBe(SHORT);
    expect(buttons()).toEqual([]);
    for (const claim of ["Returned", "Set down", "Held", "Related", "isn't here"])
      expect(host.textContent).not.toContain(claim);
  });

  it("measures the first render of the remembered path against a full page of rows", () => {
    // 500 rows, as the collection keeps at most; the thought is the last
    // one, so the lookup walks all of them. Each run starts cold: the
    // in-memory copy is dropped, so localStorage is read and parsed again.
    const rows: Row[] = Array.from({ length: 499 }, (_, i) => ({
      _id: `t_${i}`,
      preview: `A remembered thought, number ${i}, of ordinary length.`,
      createdAt: CREATED - i * 60_000,
      whole: true,
    }));
    rows.push(ROWS[0]);
    const stored = JSON.stringify({
      date: "2026-06-14",
      answer: { thoughts: rows, resurfacedId: null },
    });

    const times: number[] = [];
    for (let run = 0; run < 21; run++) {
      act(() => root.unmount());
      clearCachedQueries();
      window.localStorage.setItem("drft:auth-seen", A);
      window.localStorage.setItem(`drft:query:v1:${A}:collection`, stored);
      root = createRoot(host);
      const start = performance.now();
      render();
      times.push(performance.now() - start);
      expect(h1()?.textContent).toBe(SHORT);
    }
    const sorted = times.slice(1).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    console.log(
      `[measured, headless happy-dom] first render with the words, 500 remembered rows (${stored.length} bytes parsed): ` +
        `first run ${times[0].toFixed(2)} ms, then median ${median.toFixed(2)} ms, ` +
        `min ${sorted[0].toFixed(2)} ms, max ${sorted.at(-1)?.toFixed(2)} ms over ${sorted.length} runs`,
    );
    // A loose ceiling: the point is that no network leg is in this path.
    expect(median).toBeLessThan(100);
  });
});
