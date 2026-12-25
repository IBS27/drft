import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useConvex, useConvexAuth, useQuery } from "convex/react";
import { api } from "@drft/backend/convex/_generated/api";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { useHold, type ToggleHold } from "../held/useHold";
import { FindResults } from "../search/FindResults";
import {
  hitOptionId,
  useThoughtSearch,
  type Hit,
} from "../search/useThoughtSearch";
import {
  ArrowBendUpLeft,
  BookmarkSimple,
  CaretDown,
  GearSix,
  Graph,
  MagnifyingGlass,
  Moon,
  PencilSimpleLine,
} from "../ui/Icons";
import { Kbd } from "../ui/Kbd";
import { Skeleton } from "../ui/Skeleton";
import { Wordmark } from "../ui/Wordmark";
import { ageLabel, clip, orderRows, type Group, GROUP_LABEL } from "./format";
import type { ThoughtSearch } from "./openThought";
import { ThoughtLink } from "./ThoughtLink";
import { useCachedQuery } from "./useCachedQuery";
import { useCollection } from "./useCollection";
import { useThoughtPrewarm, type HoverEvent, type ThoughtPrewarm } from "./useThoughtPrewarm";
import { useToday } from "./useToday";

const FROM_HELD: ThoughtSearch = { from: "held" };
const FROM_HOME: ThoughtSearch = {};

type RailThought = {
  _id: Id<"thoughts">;
  preview: string;
  createdAt: number;
  heldAt?: number;
};

type RestingThought = {
  _id: Id<"thoughts">;
  preview: string;
  restedAt?: number;
};

type OrderedRows = {
  pinned: RailThought | null;
  groups: { group: Group; rows: RailThought[] }[];
};

// Desktop edge rail (mounted ONLY at >= 64rem so mobile browsers never run
// rail hooks, subscriptions, or grouping).
export const Rail = memo(function Rail() {
  const { date, dayStart: now } = useToday();
  const activeId = useRouterState({
    select: (s) =>
      (s.matches.find((match) => match.routeId === "/thought/$thoughtId")
        ?.params.thoughtId ?? null) as Id<"thoughts"> | null,
  });
  const fromHeld = useRouterState({
    select: (s) =>
      s.matches.some(
        (match) =>
          match.routeId === "/thought/$thoughtId" &&
          match.search.from === "held",
      ),
  });
  const backTo = fromHeld ? "/held" : "/";
  const convex = useConvex();
  const { isAuthenticated } = useConvexAuth();
  const data = useCollection(date);
  const [restingOpen, setRestingOpen] = useState(false);

  // Only check whether ANY resting thought exists while collapsed (1 DB read);
  // subscribe to the full up-to-500 resting list only when expanded.
  const hasResting = useQuery(
    api.thoughts.hasResting,
    isAuthenticated && !restingOpen ? {} : "skip",
  );
  const resting = useCachedQuery(
    api.thoughts.resting,
    isAuthenticated && restingOpen ? {} : "skip",
    "resting",
  );

  const prewarmList = useCallback(
    (which: "held" | "resting") => {
      if (!isAuthenticated) return;
      if (which === "held") {
        convex.prewarmQuery({
          query: api.thoughts.held,
          args: {},
          extendSubscriptionFor: 10_000,
        });
      } else {
        convex.prewarmQuery({
          query: api.thoughts.resting,
          args: {},
          extendSubscriptionFor: 10_000,
        });
      }
    },
    [convex, isAuthenticated],
  );

  const toggleHold = useHold();
  const onHome = useRouterState({ select: (s) => s.location.pathname === "/" });
  const search = fromHeld ? FROM_HELD : FROM_HOME;
  const navigate = useNavigate();
  const prewarm = useThoughtPrewarm();

  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { hits, active, setActive, onResultsKey } = useThoughtSearch(query);
  const listboxId = useId();
  const closeFind = useCallback(() => {
    setFindOpen(false);
    setQuery("");
  }, []);

  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  const prepareNavigation = useCallback(
    (thoughtId: Id<"thoughts">, hover?: HoverEvent) => {
      // The open thought is already subscribed, so keeping it warm is free.
      if (activeRef.current) prewarm(activeRef.current);
      prewarm(thoughtId, hover);
    },
    [prewarm],
  );
  const goHit = useCallback(
    (hit: Hit) => {
      prepareNavigation(hit._id);
      closeFind();
      void navigate({
        to: "/thought/$thoughtId",
        params: { thoughtId: hit._id },
        search,
      });
    },
    [prepareNavigation, closeFind, navigate, search],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector("[data-overlay]") !== null) return;
      const target = e.target as HTMLElement | null;
      const typing =
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA");
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setQuery("");
        setFindOpen((o) => !o);
      } else if (
        e.key === "/" &&
        !typing &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        e.preventDefault();
        setFindOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const ordered = useMemo((): OrderedRows => {
    if (!data) return { pinned: null, groups: [] };
    return orderRows(data.thoughts, data.resurfacedId, now);
  }, [data, now]);

  const flat = useMemo(
    () => [
      ...(ordered.pinned ? [ordered.pinned._id] : []),
      ...ordered.groups.flatMap(({ rows }) => rows.map((t) => t._id)),
      ...(restingOpen && resting ? resting.map((t) => t._id) : []),
    ],
    [ordered, resting, restingOpen],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA")
      )
        return;
      if (document.querySelector("[data-overlay]") !== null) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        if (findOpen) {
          closeFind();
          return;
        }
        if (activeId) void navigate({ to: backTo });
        return;
      }
      if (e.key !== "j" && e.key !== "k") return;
      if (findOpen) return;
      const i = activeId ? flat.indexOf(activeId) : -1;
      if (activeId && i === -1) return;
      const next = flat[i + (e.key === "j" ? 1 : -1)];
      if (next) {
        prepareNavigation(next);
        void navigate({
          to: "/thought/$thoughtId",
          params: { thoughtId: next },
          search,
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flat, activeId, backTo, search, navigate, prepareNavigation, findOpen, closeFind]);

  const loading = data === undefined;
  const finding = findOpen && query.trim() !== "";
  const showRestingToggle = restingOpen
    ? (resting?.length ?? 0) > 0
    : hasResting === true;

  return (
    <nav
      aria-label="workspace"
      data-finding={finding || undefined}
      className="fixed inset-y-0 left-0 flex w-72 flex-col border-r border-line bg-rail xl:w-80"
    >
      <div className="flex flex-none flex-col gap-[18px] px-3 pt-6 pb-4">
        <div className="flex items-center justify-between">
          <Link to="/" className="pl-3">
            <Wordmark />
          </Link>
          <Link
            to="/settings"
            aria-label="Settings"
            className="flex size-8 items-center justify-center rounded-full text-pt transition-colors hover:bg-tint hover:text-ink aria-[current=page]:bg-line/55 aria-[current=page]:text-ink"
          >
            <GearSix aria-hidden="true" className="text-[17px]" />
          </Link>
        </div>

        {/* Find sits inside the rail itself; clicking opens the field in place. */}
        {findOpen ? (
          <div
            data-rail-find
            className="flex h-9 items-center gap-2 rounded-card bg-pg pr-1.5 pl-3 ring-1 ring-dot-edge ring-inset"
          >
            <MagnifyingGlass aria-hidden="true" className="flex-none text-[15px] text-pt" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  closeFind();
                } else {
                  onResultsKey(e, goHit);
                }
              }}
              autoFocus
              placeholder="Find a thought"
              aria-label="find a thought"
              role="combobox"
              aria-expanded={finding}
              aria-controls={listboxId}
              aria-activedescendant={
                hits && hits[active] ? hitOptionId(listboxId, active) : undefined
              }
              className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-pl"
            />
            <button type="button" onClick={closeFind} aria-label="close find">
              <Kbd className="bg-scr text-pt ring-1 ring-line ring-inset transition-colors hover:text-ink">
                esc
              </Kbd>
            </button>
          </div>
        ) : (
          <button
            type="button"
            data-rail-find
            onClick={() => setFindOpen(true)}
            className="flex h-9 items-center gap-2 rounded-card bg-pg px-3 text-left text-[14px] text-pl ring-1 ring-line ring-inset transition-colors hover:text-ink hover:ring-pl/50"
          >
            <MagnifyingGlass aria-hidden="true" className="flex-none text-[15px]" />
            <span className="min-w-0 flex-1">Find…</span>
            <Kbd className="text-pl">⌘K</Kbd>
          </button>
        )}

        <div className="flex flex-col gap-0.5">
          <Link to="/" className={PLACE_BASE}>
            <PencilSimpleLine aria-hidden="true" className="text-[16px]" />
            New thought
          </Link>
          <Link
            to="/held"
            onPointerEnter={() => prewarmList("held")}
            onFocus={() => prewarmList("held")}
            className={PLACE}
          >
            <BookmarkSimple aria-hidden="true" className="text-[16px]" />
            Held
          </Link>
          <Link
            to="/resting"
            onPointerEnter={() => prewarmList("resting")}
            onFocus={() => prewarmList("resting")}
            className={PLACE}
          >
            <Moon aria-hidden="true" className="text-[16px]" />
            Resting
          </Link>
          <Link to="/connections" className={PLACE}>
            <Graph aria-hidden="true" className="text-[16px]" />
            Connections
          </Link>
        </div>
      </div>

      {/* Edge to edge with the search field and the cards below. */}
      <div aria-hidden="true" className="mx-3 h-px flex-none bg-line" />
      <div className="relative min-h-0 flex-1">
        <div
          role="region"
          aria-label="collection"
          aria-busy={loading}
          className="h-full overflow-y-auto px-3 pt-4 pb-10 [scrollbar-width:none]"
        >
          {finding && (
            <FindResults
              query={query}
              hits={hits}
              active={active}
              setActive={setActive}
              now={now}
              go={goHit}
              prewarm={prepareNavigation}
              listboxId={listboxId}
            />
          )}
          {/* Finding hides the rows instead of unmounting them: building 500
              of them again is what made closing find slow. */}
          <div hidden={finding}>
            {loading ? (
              <RailSkeleton />
            ) : (
              <RailList
                ordered={ordered}
                now={now}
                onHome={onHome}
                activeId={activeId}
                search={search}
                prewarm={prepareNavigation}
                toggleHold={toggleHold}
                showRestingToggle={showRestingToggle}
                restingOpen={restingOpen}
                setRestingOpen={setRestingOpen}
                resting={resting}
                prewarmList={prewarmList}
              />
            )}
          </div>
        </div>
        {/* Static bottom fade overlay avoids expensive per-frame scroll mask compositing. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-rail to-transparent"
        />
      </div>
    </nav>
  );
});

export default Rail;

// Memoized apart from the rail so typing in find never touches the rows.
const RailList = memo(function RailList({
  ordered,
  now,
  onHome,
  activeId,
  search,
  prewarm,
  toggleHold,
  showRestingToggle,
  restingOpen,
  setRestingOpen,
  resting,
  prewarmList,
}: {
  ordered: OrderedRows;
  now: number;
  onHome: boolean;
  activeId: Id<"thoughts"> | null;
  search: ThoughtSearch;
  prewarm: ThoughtPrewarm;
  toggleHold: ToggleHold;
  showRestingToggle: boolean;
  restingOpen: boolean;
  setRestingOpen: Dispatch<SetStateAction<boolean>>;
  resting: RestingThought[] | undefined;
  prewarmList: (which: "held" | "resting") => void;
}) {
  return (
    <>
      {ordered.pinned && !onHome && (
        <BackToday
          id={ordered.pinned._id}
          preview={ordered.pinned.preview}
          heldAt={ordered.pinned.heldAt}
          active={ordered.pinned._id === activeId}
          prewarm={prewarm}
          search={search}
        />
      )}
      {ordered.groups.map(({ group, rows }, gi) => (
        <div key={group}>
          <GroupHeader group={group} first={gi === 0 && !(ordered.pinned && !onHome)} />
          {rows.map((t) => (
            <RailRow
              key={t._id}
              id={t._id}
              preview={t.preview}
              time={ageLabel(t.createdAt, now)}
              active={t._id === activeId}
              prewarm={prewarm}
              search={search}
              heldAt={t.heldAt}
              toggleHold={toggleHold}
            />
          ))}
        </div>
      ))}
      {showRestingToggle && (
        <div>
          <button
            type="button"
            aria-expanded={restingOpen}
            aria-controls="rail-resting-thoughts"
            onPointerEnter={() => prewarmList("resting")}
            onFocus={() => prewarmList("resting")}
            onClick={() => setRestingOpen((open) => !open)}
            className="mt-3 flex w-full items-center justify-between rounded-card px-3 py-2 text-left text-[13px] font-medium text-pt transition-colors hover:bg-tint hover:text-ink"
          >
            <span>Resting thoughts</span>
            <CaretDown
              aria-hidden="true"
              className={`text-[14px] transition-transform motion-reduce:transition-none ${restingOpen ? "rotate-180" : ""}`}
            />
          </button>

          {restingOpen && resting && (
            <div id="rail-resting-thoughts">
              {resting.map((thought) => (
                <RailRow
                  key={thought._id}
                  id={thought._id}
                  preview={thought.preview}
                  time={thought.restedAt ? ageLabel(thought.restedAt, now) : ""}
                  active={thought._id === activeId}
                  prewarm={prewarm}
                  search={search}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
});

function GroupHeader({ group, first }: { group: Group; first: boolean }) {
  return (
    <div className={`px-3 pb-1.5 text-[13px] font-medium text-pl ${first ? "pt-2" : "pt-6"}`}>
      {GROUP_LABEL[group]}
    </div>
  );
}

const PLACE_BASE =
  "flex h-9 items-center gap-2.5 rounded-card px-3 text-[14.5px] text-ink transition-colors hover:bg-tint";
const PLACE = `${PLACE_BASE} aria-[current=page]:bg-line/55 aria-[current=page]:font-medium aria-[current=page]:text-ink`;
const ACTIVE_BAR = "bg-line/55";

function RailSkeleton() {
  return (
    <div role="status" aria-label="loading collection">
      <div className="flex h-[42px] items-end px-3 pb-2" aria-hidden="true">
        <Skeleton className="h-[9px] w-14" />
      </div>
      {Array.from({ length: 10 }, (_, row) => (
        <RailSkeletonRow key={row} width={SKELETON_WIDTHS[row % SKELETON_WIDTHS.length]} />
      ))}
    </div>
  );
}

const SKELETON_WIDTHS = ["w-[78%]", "w-[56%]", "w-[70%]", "w-[48%]", "w-[64%]"];

function RailSkeletonRow({ width }: { width: string }) {
  return (
    <div className="flex items-center gap-2.5 px-3 py-[9px]">
      <span className="flex h-[22px] min-w-0 flex-1 items-center">
        <Skeleton className={`h-[9px] ${width}`} />
      </span>
      <Skeleton className="h-[9px] w-7" />
    </div>
  );
}

const BackToday = memo(function BackToday({
  id,
  preview,
  heldAt,
  active,
  prewarm,
  search,
}: {
  id: Id<"thoughts">;
  preview: string;
  heldAt?: number;
  active: boolean;
  prewarm: ThoughtPrewarm;
  search: ThoughtSearch;
}) {
  return (
    <Link
      to="/thought/$thoughtId"
      params={{ thoughtId: id }}
      search={search}
      data-hold-id={id}
      data-held-at={heldAt ?? ""}
      data-hold-notice=""
      onPointerEnter={(e) => prewarm(id, e)}
      onPointerDown={() => prewarm(id)}
      onFocus={() => prewarm(id)}
      aria-current={active ? "page" : undefined}
      className={`relative mb-2 flex flex-col rounded-card px-3 py-2.5 ring-1 ring-(--back-edge) ring-inset transition-colors ${
        active ? ACTIVE_BAR : "bg-(--back-wash) hover:bg-tint"
      }`}
    >
      <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-dot-ink">
        <ArrowBendUpLeft aria-hidden="true" className="text-[13px]" />
        <span className="sr-only">returned today: </span>
        <span aria-hidden="true">Back today</span>
      </span>
      <span className="mt-1 line-clamp-2 text-[14.5px] leading-[1.45] text-ink">{preview}</span>
    </Link>
  );
});

const RailRow = memo(function RailRow({
  id,
  preview,
  time,
  active,
  prewarm,
  search,
  heldAt,
  toggleHold,
}: {
  id: Id<"thoughts">;
  preview: string;
  time: string;
  active: boolean;
  prewarm: ThoughtPrewarm;
  search: ThoughtSearch;
  heldAt?: number;
  toggleHold?: ToggleHold;
}) {
  const held = heldAt !== undefined;
  const link = (
    <ThoughtLink
      params={{ thoughtId: id }}
      search={search}
      onPointerEnter={(e) => prewarm(id, e)}
      onPointerDown={() => prewarm(id)}
      onFocus={() => prewarm(id)}
      aria-current={active ? "page" : undefined}
      className={`cv-row group/row relative flex items-baseline gap-4 rounded-card px-3 py-2 transition-colors ${
        active ? ACTIVE_BAR : "hover:bg-tint"
      }`}
    >
      <span
        className={`line-clamp-2 min-w-0 flex-1 text-[14px] leading-[1.45] ${active ? "text-ink" : "text-pt group-hover/row:text-ink"}`}
      >
        {clip(preview, 58)}
      </span>
      {(time || held) && (
        <span
          className={`inline-flex min-w-12 flex-none items-baseline justify-end gap-1 text-[12.5px] tabular-nums text-pl ${
            toggleHold ? "group-hover:invisible [@media(hover:none)]:visible" : ""
          }`}
        >
          {held && (
            <BookmarkSimple weight="fill" aria-label="held" className="translate-y-[1px] text-[10px] text-faint" />
          )}
          {time}
        </span>
      )}
    </ThoughtLink>
  );
  if (!toggleHold) return link;
  return (
    <div
      className="cv-row group relative"
      data-hold-id={id}
      data-held-at={heldAt ?? ""}
      data-hold-notice=""
    >
      {link}
      <button
        type="button"
        tabIndex={-1}
        onClick={() => toggleHold(id, heldAt, { notice: true })}
        aria-label={held ? "Let go" : "Hold"}
        title={held ? "Let go (h)" : "Hold (h)"}
        className="absolute top-1/2 right-1.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-full bg-tint-2 text-[13px] text-pt opacity-0 transition-[opacity,color] group-hover:opacity-100 hover:text-ink [@media(hover:none)]:hidden"
      >
        <BookmarkSimple aria-hidden="true" weight={held ? "fill" : "regular"} />
      </button>
    </div>
  );
});
