import { memo, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { ageLabel, firstLine } from "../thoughts/format";
import { Moon } from "../ui/Icons";
import { hitOptionId, type Hit } from "./useThoughtSearch";

function buildHighlightPattern(query: string): RegExp | null {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return null;
  return new RegExp(
    `(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
    "gi",
  );
}

// The words you typed, picked out where they occur in a hit.
function highlight(text: string, pattern: RegExp | null): ReactNode {
  if (!pattern) return text;
  return text.split(pattern).map((part, i) =>
    i % 2 === 1 ? (
      <mark key={i} className="rounded-[3px] bg-tint-2 px-0.5 text-ink dark:bg-[color-mix(in_oklab,var(--dot)_24%,var(--pg))]">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

export const FindResults = memo(function FindResults({
  query,
  hits,
  active,
  setActive,
  now,
  go,
  prewarm,
  listboxId,
}: {
  query: string;
  hits: Hit[] | null;
  active: number;
  setActive: (i: number) => void;
  now: number;
  go: (hit: Hit) => void;
  prewarm: (thoughtId: Id<"thoughts">) => void;
  listboxId: string;
}) {
  const pattern = useMemo(() => buildHighlightPattern(query), [query]);
  if (hits && hits.length === 0) return <Note text="Nothing found" />;
  if (!hits) return null;
  return (
    <div role="listbox" id={listboxId} aria-label="search results">
      <p className="px-3 pt-1 pb-1.5 text-[12.5px] text-pl" aria-hidden="true">
        Best matches
      </p>
      {hits.map((h, i) => (
        <HitRow
          key={h._id}
          id={hitOptionId(listboxId, i)}
          index={i}
          hit={h}
          pattern={pattern}
          active={i === active}
          divided={i > 0}
          now={now}
          go={go}
          prewarm={prewarm}
          setActive={setActive}
        />
      ))}
    </div>
  );
});

function Note({ text }: { text: string }) {
  return (
    <p className="px-3 py-2.5 text-[14px] text-pl">
      {text}
    </p>
  );
}

const HitRow = memo(function HitRow({
  id,
  index,
  hit,
  pattern,
  active,
  divided,
  now,
  go,
  prewarm,
  setActive,
}: {
  id: string;
  index: number;
  hit: Hit;
  pattern: RegExp | null;
  active: boolean;
  divided: boolean;
  now: number;
  go: (hit: Hit) => void;
  prewarm: (thoughtId: Id<"thoughts">) => void;
  setActive: (i: number) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  return (
    <button
      ref={ref}
      id={id}
      role="option"
      aria-selected={active}
      type="button"
      onClick={() => go(hit)}
      onPointerEnter={() => {
        prewarm(hit._id);
        setActive(index);
      }}
      onFocus={() => prewarm(hit._id)}
      className={`relative flex w-full items-baseline gap-2.5 rounded-card px-3 py-2.5 text-left transition-colors [--inset:12px] ${
        divided ? "divided" : ""
      } ${active ? "[@media(pointer:fine)]:bg-line/50" : ""}`}
    >
      <span
        className={`line-clamp-2 min-w-0 flex-1 text-[15px] leading-[1.4] ${active ? "text-pt [@media(pointer:fine)]:text-ink" : "text-pt"}`}
      >
        {highlight(firstLine(hit.text), pattern)}
      </span>
      {hit.status === "resting" && (
        <Moon aria-label="set down" className="flex-none translate-y-[2px] text-[13px] text-pl" />
      )}
      <span className="flex-none text-[12.5px] text-pl tabular-nums">
        {ageLabel(hit.createdAt, now)}
      </span>
    </button>
  );
});
