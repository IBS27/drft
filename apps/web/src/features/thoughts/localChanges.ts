import { api } from "@drft/backend/convex/_generated/api";
import type { OptimisticLocalStore } from "convex/browser";
import type { Collection, Local, LocalChanges, LocalSnapshot, Row } from "./collectionFeed";

// What this tab does to the collection shows before the server answers:
// on `changes`, which the collection is followed by; on `snapshot`, until
// `changes` has first answered; and on the whole `collection`, for when it is
// followed by that (collectionStore.ts).

const NOTHING: Local = { captured: [], held: new Map() };

function change(
  store: OptimisticLocalStore,
  toLocal: (local: Local) => Local,
  toWhole: (whole: Collection) => Collection,
): void {
  for (const { args, value } of store.getAllQueries(api.thoughts.changes)) {
    if (!value) continue;
    const { local = NOTHING }: LocalChanges = value;
    const next: LocalChanges = { ...value, local: toLocal(local) };
    store.setQuery(api.thoughts.changes, args, next);
  }
  for (const { args, value } of store.getAllQueries(api.thoughts.snapshot)) {
    if (!value) continue;
    const { local = NOTHING }: LocalSnapshot = value;
    const next: LocalSnapshot = { ...value, local: toLocal(local) };
    store.setQuery(api.thoughts.snapshot, args, next);
  }
  for (const { args, value } of store.getAllQueries(api.thoughts.collection))
    if (value) store.setQuery(api.thoughts.collection, args, toWhole(value));
}

export function showCaptured(store: OptimisticLocalStore, row: Row): void {
  change(
    store,
    (local) => ({ ...local, captured: [row, ...local.captured] }),
    (whole) => ({ ...whole, thoughts: [row, ...whole.thoughts] }),
  );
}

export function showHeld(
  store: OptimisticLocalStore,
  thoughtId: Row["_id"],
  heldAt: number | undefined,
): void {
  change(
    store,
    (local) => ({ ...local, held: new Map(local.held).set(thoughtId, heldAt) }),
    (whole) => ({
      ...whole,
      thoughts: whole.thoughts.map((t) => (t._id === thoughtId ? { ...t, heldAt } : t)),
    }),
  );
}
