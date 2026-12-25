import { Link } from "@tanstack/react-router";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import type { ThoughtPrewarm } from "../thoughts/useThoughtPrewarm";
import { memo } from "react";
import { heldAge } from "../thoughts/format";
import { BookmarkSimple } from "../ui/Icons";
import type { HeldCard } from "./layout";
import type { ToggleHold } from "./useHold";

// While a card is hovered or focused, the cards it's related to are
// highlighted and the rest step back via CSS container dimming (so hovering
// never re-renders all 200 cards).
export type CardState = "rest" | "focus" | "related";

const FROM_HELD = { from: "held" as const };

const STATE_CLASS: Record<CardState, string> = {
  rest: "hover:bg-tint",
  focus: "bg-tint",
  related: "bg-tint/60",
};

export const HeldCardView = memo(function HeldCardView({
  card,
  links,
  now,
  state,
  onFocusCard,
  toggle,
  prewarm,
}: {
  card: HeldCard;
  links: number;
  now: number;
  state: CardState;
  onFocusCard: (id: Id<"thoughts"> | null) => void;
  toggle: ToggleHold;
  prewarm: ThoughtPrewarm;
}) {
  const age = heldAge(card.heldAt, now);
  const trimmedNotes = card.notes.trim();
  const nl = trimmedNotes.indexOf("\n");
  const notes = (nl === -1 ? trimmedNotes : trimmedNotes.slice(0, nl)).trim();
  return (
    <article
      data-hold-id={card._id}
      data-held-at={card.heldAt}
      data-hold-notice=""
      data-near={state !== "rest" ? "" : undefined}
      onPointerEnter={(e) => {
        onFocusCard(card._id);
        prewarm(card._id, e);
      }}
      onPointerLeave={() => onFocusCard(null)}
      onFocus={() => {
        onFocusCard(card._id);
        prewarm(card._id);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) onFocusCard(null);
      }}
      className={`cv-row group divided relative -mx-2.5 rounded-card transition-[opacity,background-color] duration-200 first:before:hidden motion-reduce:transition-none ${STATE_CLASS[state]}`}
    >
      {state === "related" && (
        <span className="absolute top-2 right-11 rounded-full bg-pg px-1.5 text-[11.5px] leading-[17px] font-medium text-dot-ink ring-1 ring-dot-edge ring-inset">
          Related
        </span>
      )}
      <Link
        to="/thought/$thoughtId"
        params={{ thoughtId: card._id }}
        search={FROM_HELD}
        className="block rounded-card px-2.5 py-4"
      >
        <p className="line-clamp-10 text-[16px] leading-[1.45] text-pretty whitespace-pre-wrap text-ink [@media(hover:hover)]:pr-8">
          {card.text}
        </p>
        {notes && (
          <p className="mt-2 line-clamp-2 pl-2.5 text-[14px] leading-[1.55] text-pretty text-pt shadow-[inset_2px_0_0_var(--line)] md:line-clamp-1">
            {notes}
          </p>
        )}
        <span className="mt-2.5 flex items-center gap-2 text-[13px] text-pl">
          <span className="whitespace-nowrap tabular-nums">
            Held {age.long}
            {links > 0 && " · echoes another"}
          </span>
        </span>
      </Link>
      <button
        type="button"
        onClick={() => toggle(card._id, card.heldAt, { notice: true })}
        aria-label="Let go"
        title="Let go (h)"
        className="absolute top-3.5 right-2 flex size-7 items-center justify-center rounded-full bg-line/70 text-[13px] text-pt opacity-0 transition-opacity hover:bg-tint hover:text-ink group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
      >
        <BookmarkSimple aria-hidden="true" weight="fill" />
      </button>
    </article>
  );
});
