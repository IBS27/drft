import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { useMemo } from "react";
import { readCached, useCacheOwner } from "./useCachedQuery";
import { NAME, type Kept } from "./useCollection";

export type RememberedThought = { text: string; createdAt: number };

// A thought's words, if this browser already has all of them. The
// remembered collection (useCollection) keeps a row per thought, and the
// server marks a row `whole` when its preview is the thought to the
// character — so the thought's page can open on the words themselves while
// the session and the live answer are still on their way.
//
// Nothing new is stored. The row is read under the same trust that paints
// the remembered collection (useCacheOwner): the signed-in user's rows, or
// the remembered user's until Clerk has loaded; nobody's once it is known
// that nobody is signed in. A row that isn't marked — a longer thought, a
// copy remembered before the server sent the mark, a thought past the
// remembered page — is no answer, and the page waits as it always has:
// part of a thought is never shown as the thought.
export function useRememberedThought(
  thoughtId: Id<"thoughts">,
  wanted: boolean,
): RememberedThought | undefined {
  const { readAs } = useCacheOwner();
  return useMemo(() => {
    if (!wanted || !readAs) return undefined;
    const row = readCached<Kept>(readAs, NAME)?.answer?.thoughts?.find(
      (t) => t._id === thoughtId,
    );
    if (row?.whole !== true || typeof row.preview !== "string") return undefined;
    return { text: row.preview, createdAt: row.createdAt };
  }, [wanted, readAs, thoughtId]);
}
