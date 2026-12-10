import { useMutation } from "convex/react";
import { api } from "@drft/backend/convex/_generated/api";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { Check, PencilSimpleLine } from "../ui/Icons";

const SAVE_DELAY_MS = 600;
// Mirrors NOTES_LIMIT in convex/thoughts.ts.
const NOTES_LIMIT = 20_000;

// Your own writing next to the thought: one field, no save button. Receives
// `serverNotes` from an independent `api.thoughts.notes` subscription so
// frequent autosaves never re-read the thought's connections, and blocks
// editing/saving until `serverNotes` has loaded so typing early can never
// wipe existing notes.
export const NotesField = memo(function NotesField({
  thoughtId,
  serverNotes,
}: {
  thoughtId: Id<"thoughts">;
  serverNotes: string | undefined;
}) {
  const loaded = serverNotes !== undefined;
  const notes = serverNotes ?? "";
  const setNotes = useMutation(api.thoughts.setNotes).withOptimisticUpdate(
    (localStore, args) => {
      localStore.setQuery(
        api.thoughts.notes,
        { thoughtId: args.thoughtId },
        // The server keeps nothing for whitespace-only text.
        args.text.trim() === "" ? "" : args.text,
      );
    },
  );

  const [text, setText] = useState(notes);
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [editing, setEditing] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const focused = useRef(false);
  const hydrated = useRef(loaded);
  const saved = useRef<string | null>(loaded ? notes : null);
  const latest = useRef(notes);
  const timer = useRef<number | undefined>(undefined);
  const inFlight = useRef(0);
  const prevLenRef = useRef(notes.length);

  const settle = () => {
    if (
      inFlight.current === 0 &&
      timer.current === undefined &&
      saved.current !== null &&
      saved.current === latest.current
    )
      setStatus("saved");
  };

  const save = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (!hydrated.current) return;
    const value = latest.current;
    if (value === saved.current) {
      setStatus((s) => (s === "saving" && inFlight.current === 0 ? "saved" : s));
      return;
    }
    saved.current = value;
    setFailed(false);
    setStatus("saving");
    inFlight.current += 1;
    void setNotes({ thoughtId, text: value })
      .then(() => {
        inFlight.current -= 1;
        settle();
      })
      .catch(() => {
        inFlight.current -= 1;
        if (saved.current !== value) {
          settle();
          return;
        }
        saved.current = null;
        setFailed(true);
        setStatus("idle");
      });
  };

  const change = (value: string) => {
    if (!hydrated.current) return;
    setText(value);
    latest.current = value;
    setStatus("saving");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(save, SAVE_DELAY_MS);
  };

  useEffect(() => {
    if (serverNotes === undefined) return;
    if (!hydrated.current) {
      hydrated.current = true;
      saved.current = serverNotes;
      latest.current = serverNotes;
      setText(serverNotes);
      return;
    }
    if (focused.current || timer.current !== undefined) return;
    if (saved.current !== latest.current || serverNotes === latest.current) return;
    saved.current = serverNotes;
    latest.current = serverNotes;
    setText(serverNotes);
  }, [serverNotes]);

  const flush = useRef(save);
  flush.current = save;
  useEffect(() => {
    const onLeave = () => flush.current();
    window.addEventListener("pagehide", onLeave);
    return () => {
      window.removeEventListener("pagehide", onLeave);
      flush.current();
    };
  }, []);

  const reading = !editing && text.trim() !== "";

  // Only measure height when the textarea is visible (not sr-only reading mode),
  // and skip shrinking reset while growing forward on existing space.
  const fit = () => {
    const el = field.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  };
  useLayoutEffect(() => {
    if (reading) return;
    const el = field.current;
    if (!el) return;
    const prevLen = prevLenRef.current;
    prevLenRef.current = text.length;
    if (text.length > prevLen && el.style.height && el.style.height !== "0px") {
      if (el.scrollHeight > el.clientHeight) {
        el.style.height = `${el.scrollHeight}px`;
      }
      return;
    }
    fit();
  }, [text, editing, reading]);

  // Re-measure ONLY when width changes (prevents height-change ResizeObserver feedback loop).
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(([entry]) => {
      const nextWidth = Math.round(entry.contentRect.width);
      if (nextWidth > 0 && nextWidth !== lastWidth) {
        lastWidth = nextWidth;
        fit();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="group mt-8 flex w-full flex-col gap-3">
      <div className="flex h-6 items-center justify-between gap-3">
        <label
          htmlFor="thought-notes"
          className="inline-flex cursor-text items-center gap-1.5 text-[14px] font-medium text-pt transition-colors group-focus-within:text-ink"
        >
          Notes
        </label>
        <span className="inline-flex items-center gap-1 text-[12.5px] text-pl">
          {failed ? null : status === "saving" ? (
            "Saving…"
          ) : status === "saved" ? (
            <>
              <Check aria-hidden="true" className="text-[13px]" />
              Saved
            </>
          ) : null}
        </span>
      </div>
      <div className="relative">
        {reading && (
          <div
            aria-hidden="true"
            onMouseDown={(e) => {
              e.preventDefault();
              field.current?.focus();
            }}
            className="notes-field cursor-text space-y-1.5 rounded-card bg-scr text-[15px] text-ink ring-1 ring-line ring-inset transition-shadow hover:ring-pl/30"
          >
            {text.split("\n").map((line, i) => (
              <p key={i} className="min-h-[1.6em] whitespace-pre-wrap">
                {line}
              </p>
            ))}
          </div>
        )}
        <textarea
          id="thought-notes"
          ref={field}
          value={text}
          rows={1}
          readOnly={!loaded}
          aria-busy={!loaded || undefined}
          maxLength={NOTES_LIMIT}
          onChange={(e) => change(e.target.value)}
          onFocus={() => {
            focused.current = true;
            setEditing(true);
          }}
          onBlur={() => {
            focused.current = false;
            setEditing(false);
            if (!hydrated.current) return;
            if (latest.current.trim() === "") {
              latest.current = "";
              setText("");
            }
            save();
          }}
          placeholder={loaded ? "Write around it…" : ""}
          className={`notes-field w-full resize-none overflow-hidden rounded-card bg-scr ${reading ? "sr-only" : ""} text-[15px] text-ink ring-1 ring-line outline-none ring-inset transition-shadow placeholder:text-ph hover:ring-pl/30 focus:ring-pl/50`}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={() => field.current?.focus()}
          className="absolute top-1.5 right-1.5 flex size-8 items-center justify-center rounded-full text-[16px] text-pt transition-[opacity,background-color,color] group-focus-within:pointer-events-none group-focus-within:opacity-0 hover:bg-tint hover:text-ink"
        >
          <PencilSimpleLine />
        </button>
      </div>
      {failed && (
        <div
          role="status"
          className="flex items-center gap-2 pl-[18px] text-[13px]"
        >
          <span className="text-dot-ink">Couldn't save your notes.</span>
          <button
            type="button"
            onClick={() => {
              saved.current = null;
              save();
            }}
            className="rounded-full px-2.5 py-1 font-medium text-ink transition-colors hover:bg-tint"
          >
            Retry
          </button>
        </div>
      )}
    </div>
  );
});
