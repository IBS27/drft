import { useAuth } from "@clerk/clerk-react";
import { useMutation } from "convex/react";
import { api } from "@drft/backend/convex/_generated/api";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { readSeenUser } from "../auth/seenUser";
import { useSession } from "../auth/useSession";
import { Check } from "../ui/Icons";
import { captureDayLabel, clockTime, localDate, previewOf, refreshFormatters } from "./format";
import { drain, queue } from "./pendingCaptures";

// Desktop autofocus invites typing; on touch the same attribute pops the
// keyboard over the collection on every visit.
const coarsePointer = window.matchMedia("(pointer: coarse)").matches;

// Isolated live clock: ticks on minute boundaries with cached Intl formatters,
// so keystrokes in CaptureField never construct Intl objects or re-format dates.
const CaptureClock = memo(function CaptureClock() {
  const [label, setLabel] = useState(() => {
    const t = Date.now();
    return `${captureDayLabel(t)} · ${clockTime(t)}`;
  });

  useEffect(() => {
    let timeoutId: number | undefined;
    const update = () => {
      refreshFormatters();
      const t = Date.now();
      setLabel(`${captureDayLabel(t)} · ${clockTime(t)}`);
      const msIntoMinute = t % 60_000;
      timeoutId = window.setTimeout(update, 60_000 - msIntoMinute + 50);
    };
    const msIntoMinute = Date.now() % 60_000;
    timeoutId = window.setTimeout(update, 60_000 - msIntoMinute + 50);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        window.clearTimeout(timeoutId);
        update();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(timeoutId);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return <span className="text-[14px] text-pl tabular-nums">{label}</span>;
});

// The web capture input obeys the same rules as iOS: one field, keep,
// no questions asked. Verbatim in; Keep is a vermilion button you can see
// from across the room, and a brief "Kept" acknowledges.
export const CaptureField = memo(function CaptureField() {
  // Only a connection that is carrying the session takes a thought; any
  // other moment — a handshake, a token being refreshed — it goes on the
  // queue, which a closed tab cannot lose.
  const ready = useSession() === "ready";
  const readyRef = useRef(ready);
  useEffect(() => {
    readyRef.current = ready;
  }, [ready]);
  const { userId } = useAuth();
  // Lazy ref initialization avoids calling localStorage.getItem on every render.
  const ownerRef = useRef<string | null | undefined>(undefined);
  if (ownerRef.current === undefined) {
    ownerRef.current = userId ?? readSeenUser();
  }
  useEffect(() => {
    if (userId) ownerRef.current = userId;
  }, [userId]);
  const capture = useMutation(api.thoughts.capture).withOptimisticUpdate(
    (localStore, args) => {
      // The kept thought appears in the collection the instant the dot
      // does, not a round-trip later. Convex swaps in the real row.
      const now = Date.now();
      const date = localDate(now);
      const current = localStore.getQuery(api.thoughts.collection, { date });
      if (!current) return;
      localStore.setQuery(api.thoughts.collection, { date }, {
        ...current,
        thoughts: [
          {
            _id: crypto.randomUUID() as Id<"thoughts">,
            preview: previewOf(args.text),
            createdAt: now,
            heldAt: undefined,
          },
          ...current.thoughts,
        ],
      });
    },
  );
  const [text, setText] = useState("");
  const [kept, setKept] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const prevTextLenRef = useRef(0);
  const keptTimerRef = useRef<number | undefined>(undefined);

  const captureRef = useRef(capture);
  captureRef.current = capture;

  const textRef = useRef(text);
  textRef.current = text;

  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(keptTimerRef.current);
    };
  }, []);

  const recover = useCallback((trimmed: string, owner: string | null) => {
    if (!mountedRef.current || !readyRef.current || textRef.current !== "") {
      queue(trimmed, owner);
      return;
    }
    textRef.current = trimmed;
    setText(trimmed);
  }, []);

  const send = useCallback(
    (trimmed: string) => {
      const owner = ownerRef.current ?? null;
      void captureRef
        .current({ text: trimmed })
        .catch(() => recover(trimmed, owner));
    },
    [recover],
  );

  useEffect(() => {
    if (!ready || !userId) return;
    for (const trimmed of drain(userId)) send(trimmed);
  }, [ready, userId, send]);

  // Grow/shrink height with content, skipping forced reflow when typing
  // forward on an existing height that hasn't overflowed yet.
  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const prevLen = prevTextLenRef.current;
    prevTextLenRef.current = text.length;
    if (!text) {
      el.style.height = "";
      return;
    }
    if (text.length > prevLen && el.style.height) {
      if (el.scrollHeight > el.clientHeight) {
        el.style.height = `${el.scrollHeight}px`;
      }
      return;
    }
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const keep = () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    textRef.current = "";
    setText("");
    setKept(true);
    window.clearTimeout(keptTimerRef.current);
    keptTimerRef.current = window.setTimeout(() => setKept(false), 1100);
    if (ready) send(trimmed);
    else queue(trimmed, ownerRef.current ?? null);
  };

  const typed = text.trim() !== "";

  return (
    <div data-capture className="flex w-full max-w-[608px] flex-col rounded-[14px] bg-scr px-4 pt-4 pb-3.5 shadow-lift ring-1 ring-line ring-inset sm:px-10 sm:pt-8 sm:pb-7">
      <CaptureClock />
      <textarea
        ref={areaRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            keep();
          }
        }}
        autoFocus={!coarsePointer}
        rows={1}
        aria-label="A thought"
        placeholder="Write a thought…"
        className="mt-3 min-h-[36px] w-full resize-none overflow-hidden bg-transparent text-[24px] leading-[1.42] tracking-[-0.014em] text-ink caret-dot outline-none placeholder:text-ph sm:mt-5 sm:min-h-0 sm:text-[30px]"
      />
      <div className="mt-4 flex h-[42px] items-center justify-between gap-4">
        {kept ? (
          <span
            role="status"
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-tint px-3.5 text-[13.5px] font-medium text-dot-ink"
          >
            <Check aria-hidden="true" weight="bold" className="text-[14px]" />
            Kept
          </span>
        ) : (
          <span className="text-[13px] text-pl">
            {typed ? (coarsePointer ? "" : "Shift ↵ for a new line") : "Unfinished is fine"}
          </span>
        )}
        <button
          type="button"
          onClick={keep}
          disabled={!typed}
          className="inline-flex h-[42px] items-center gap-2.5 rounded-full bg-dot px-5 text-[15px] font-semibold text-on-dot shadow-[0_3px_10px_-6px_color-mix(in_oklab,var(--ink)_25%,transparent)] transition-[scale,filter,background-color,color,box-shadow] duration-200 hover:brightness-105 active:scale-[0.98] disabled:bg-transparent disabled:font-medium disabled:text-mut disabled:shadow-none disabled:ring-1 disabled:ring-line disabled:ring-inset disabled:hover:brightness-100 disabled:active:scale-100 motion-reduce:transition-none"
        >
          Keep
          {!coarsePointer && (
            <kbd className="font-mono text-[13px] opacity-70">↵</kbd>
          )}
        </button>
      </div>
    </div>
  );
});
