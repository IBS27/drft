import {
  createFileRoute,
  Link,
  useElementScrollRestoration,
} from "@tanstack/react-router";
import { memo, useMemo } from "react";
import { openSearch } from "../features/search/openSearch";
import { CaptureField } from "../features/thoughts/CaptureField";
import { ageLabel, orderRows, GROUP_LABEL } from "../features/thoughts/format";
import { useCollection } from "../features/thoughts/useCollection";
import { useFirstRows } from "../features/thoughts/useFirstRows";
import { useThoughtPrewarm } from "../features/thoughts/useThoughtPrewarm";
import { useToday } from "../features/thoughts/useToday";
import {
  ArrowBendUpLeft,
  BookmarkSimple,
  CaretRight,
  GearSix,
  MagnifyingGlass,
} from "../features/ui/Icons";
import { SkeletonRows } from "../features/ui/Skeleton";
import { useDesktop } from "../features/ui/useDesktop";
import { Wordmark } from "../features/ui/Wordmark";
import type { Id } from "@drft/backend/convex/_generated/dataModel";

export const Route = createFileRoute("/")({ component: Collection });

const NO_ROWS: Row[] = [];

const HEADER_PILL =
  "inline-flex h-11 items-center gap-1.5 rounded-full px-3 text-[14.5px] font-medium text-ink transition-colors hover:bg-tint lg:hidden";

const HEADER_ICON =
  "flex size-11 items-center justify-center rounded-full text-pt transition-colors hover:bg-tint hover:text-ink lg:hidden [&>svg]:size-[19px]";

type Row = {
  _id: Id<"thoughts">;
  preview: string;
  createdAt: number;
  heldAt?: number;
};

function Collection() {
  const desktop = useDesktop();
  const { date, dayStart: now } = useToday();
  const data = useCollection(date);
  const prewarm = useThoughtPrewarm();

  const loading = data === undefined;
  const thoughts: Row[] = data?.thoughts ?? NO_ROWS;
  const resurfacedId = data?.resurfacedId ?? null;

  // On desktop, Rail renders the grouped list; home only needs today's pinned
  // thought — skip running orderRows across 500 thoughts just to discard groups.
  const { pinned, groups } = useMemo(() => {
    if (desktop) {
      const found =
        resurfacedId !== null
          ? (thoughts.find((t) => t._id === resurfacedId) ?? null)
          : null;
      return { pinned: found, groups: [] };
    }
    return orderRows(thoughts, resurfacedId, now);
  }, [desktop, thoughts, resurfacedId, now]);

  // Coming back to a scrolled list, the router scrolls as soon as the page
  // has rendered — every row has to be there for it to land on the same one.
  const kept = useElementScrollRestoration({ getElement: () => window });
  const shown = useFirstRows(groups, (kept?.scrollY ?? 0) > 0);

  const hasList = loading || thoughts.length > 0;

  return (
    <main className="flex min-h-dvh flex-col">
      <header className="relative z-10 flex h-14 items-center justify-between pr-2 pl-5 lg:pointer-events-none lg:h-8 lg:justify-end lg:pr-7">
        <span className="lg:hidden">
          <Wordmark />
        </span>
        <span className="flex items-center gap-0.5">
          <Link to="/held" className={HEADER_PILL}>
            Held
          </Link>
          <Link to="/resting" className={HEADER_PILL}>
            Resting
          </Link>
          <button
            type="button"
            onClick={openSearch}
            aria-label="Find a thought"
            className={HEADER_ICON}
          >
            <MagnifyingGlass aria-hidden="true" />
          </button>
          <Link to="/settings" aria-label="Settings" className={HEADER_ICON}>
            <GearSix aria-hidden="true" />
          </Link>
        </span>
      </header>

      <div className="flex flex-1 flex-col lg:pl-72 xl:pl-80">
        <section
          className={
            hasList
              ? "flex flex-col items-center px-5 pt-3 pb-2 sm:px-6 sm:pt-8 lg:flex-1 lg:justify-start lg:px-10 lg:pt-0 lg:pb-24"
              : "flex flex-1 flex-col items-center justify-center px-4 pb-24 sm:px-6"
          }
        >
          <CaptureField />
          {desktop && pinned && (
            <div data-capture className="mt-6 hidden w-full max-w-[608px] lg:block">
              <BackToday t={pinned} prewarm={prewarm} wide />
            </div>
          )}
        </section>

        {hasList && !desktop && (
          <section className="mx-auto w-full max-w-2xl flex-1 px-1 pt-4 pb-10 sm:px-6 lg:hidden">
            {loading ? (
              <SkeletonRows heading count={5} />
            ) : (
              <>
                {pinned && <BackToday t={pinned} prewarm={prewarm} />}
                {shown.map(({ group, rows }) => (
                  <div key={group}>
                    <h2 className="px-4 pt-7 pb-0.5 text-[13px] font-medium text-pl">
                      {GROUP_LABEL[group]}
                    </h2>
                    {rows.map((t, i) => (
                      <ThoughtRow
                        key={t._id}
                        id={t._id}
                        preview={t.preview}
                        held={t.heldAt !== undefined}
                        time={ageLabel(t.createdAt, now)}
                        divided={i > 0}
                        prewarm={prewarm}
                      />
                    ))}
                  </div>
                ))}
              </>
            )}
          </section>
        )}
      </div>
    </main>
  );
}

function BackToday({
  t,
  prewarm,
  wide = false,
}: {
  t: Row;
  prewarm: (thoughtId: Id<"thoughts">) => void;
  wide?: boolean;
}) {
  return (
    <Link
      to="/thought/$thoughtId"
      params={{ thoughtId: t._id }}
      onPointerEnter={() => prewarm(t._id)}
      onPointerDown={() => prewarm(t._id)}
      onFocus={() => prewarm(t._id)}
      className={`group/back flex items-center rounded-[14px] bg-(--back-wash) ring-1 ring-(--back-edge) ring-inset transition-colors hover:bg-tint ${
        wide ? "gap-4 px-10 py-4" : "mx-4 mb-1 gap-3 px-4 py-3.5 sm:mx-0"
      }`}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-dot-ink">
          <ArrowBendUpLeft aria-hidden="true" className="text-[14px]" />
          <span className="sr-only">returned today: </span>
          <span aria-hidden="true">Back today</span>
        </span>
        <span
          className={`line-clamp-2 text-ink ${wide ? "text-[17px] leading-[1.45] tracking-[-0.005em]" : "text-[15px] leading-[1.45]"}`}
        >
          {t.preview}
        </span>
      </span>
      <CaretRight
        aria-hidden="true"
        className="flex-none text-[15px] text-dot-ink/60 transition-transform group-hover/back:translate-x-0.5"
      />
    </Link>
  );
}

const ThoughtRow = memo(function ThoughtRow({
  id,
  preview,
  held,
  time,
  divided,
  prewarm,
}: {
  id: Id<"thoughts">;
  preview: string;
  held: boolean;
  time: string;
  divided: boolean;
  prewarm: (thoughtId: Id<"thoughts">) => void;
}) {
  return (
    <Link
      to="/thought/$thoughtId"
      params={{ thoughtId: id }}
      onPointerEnter={() => prewarm(id)}
      onPointerDown={() => prewarm(id)}
      onFocus={() => prewarm(id)}
      className={`cv-row flex items-baseline gap-5 rounded-card px-4 py-3.5 text-[16px] text-ink transition-colors hover:bg-tint [--inset:16px] ${
        divided ? "divided" : ""
      }`}
    >
      <span className="line-clamp-2 min-w-0 flex-1 leading-[1.4]">{preview}</span>
      <span className="inline-flex min-w-[4.5rem] flex-none items-baseline justify-end gap-1 text-[13px] text-pl tabular-nums">
        {held && (
          <BookmarkSimple weight="fill" aria-label="held" className="translate-y-[1px] text-[10px] text-faint" />
        )}
        {time}
      </span>
    </Link>
  );
});
