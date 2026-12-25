import { createFileRoute, Link } from "@tanstack/react-router";
import { useConvexAuth, usePaginatedQuery, useQuery } from "convex/react";
import { api } from "@drft/backend/convex/_generated/api";
import { useEffect, useMemo } from "react";
import { useDesktop } from "../features/ui/useDesktop";
import { ConnectionsGraph } from "../features/connections/ConnectionsGraph";
import { useGroupLayouts } from "../features/connections/useGroupLayouts";
import { collectionArgs } from "../features/thoughts/collectionParts";
import { useToday } from "../features/thoughts/useToday";
import { Graph } from "../features/ui/Icons";
import { PageHeader } from "../features/ui/PageHeader";

export const Route = createFileRoute("/connections")({
  component: Connections,
});

// Fallback page size when the legacy per-thought path is used; once edges carry
// their owner, the backend returns the entire connected graph in page 1.
const PAGE_SIZE = 80;

// Connections is the desk's widest room: every thought gets the canvas,
// beside the rail (routes/__root). Narrow screens never start the graph
// query.
function Connections() {
  const desktop = useDesktop();
  const { isAuthenticated } = useConvexAuth();
  const { results, status, loadMore } = usePaginatedQuery(
    api.thoughts.connectionGraph,
    isAuthenticated && desktop ? {} : "skip",
    { initialNumItems: PAGE_SIZE },
  );

  useEffect(() => {
    if (status === "CanLoadMore") loadMore(PAGE_SIZE);
  }, [loadMore, status]);

  // Only the returned thought's id is wanted, and the collection's tail
  // carries it. The exact arguments `Rail` subscribes with (useCollection),
  // so Convex deduplicates this subscription with zero extra server work —
  // and a capture, which changes only the head, doesn't touch it.
  const today = useToday();
  const { tail } = useMemo(() => collectionArgs(today), [today]);
  const collection = useQuery(
    api.thoughts.collection,
    isAuthenticated && desktop ? tail : "skip",
  );
  const returnedId = collection?.resurfacedId ?? null;
  // The map is laid out once, when the last page is in.
  const { map, settled } = useGroupLayouts(
    results,
    returnedId,
    status === "Exhausted" && collection !== undefined,
  );
  const loading = !settled;

  return (
    <main className="flex min-h-dvh flex-col">
      <div className="flex min-h-dvh flex-col lg:hidden">
        <PageHeader title="Connections" />
        <div className="flex flex-col items-center px-8 pt-[20vh] text-center">
          <span className="flex size-12 items-center justify-center rounded-[14px] bg-scr text-[22px] text-pt shadow-lift ring-1 ring-line ring-inset">
            <Graph aria-hidden="true" />
          </span>
          <p className="mt-5 max-w-[26ch] text-[17px] font-medium text-balance text-ink">The connections map opens on a wider screen</p>
          <p className="mt-2 max-w-[30ch] text-[15px] leading-relaxed text-balance text-pl">
            Open a thought to see related thoughts.
          </p>
          <Link
            to="/"
            className="mt-6 inline-flex h-10 items-center rounded-full bg-scr px-5 text-[14px] font-medium text-pt ring-1 ring-line ring-inset transition-colors hover:bg-tint hover:text-ink"
          >
            Back to thoughts
          </Link>
        </div>
      </div>

      <div className="hidden min-h-dvh flex-1 flex-col lg:flex lg:pl-72 xl:pl-80">
        <PageHeader
          title="Connections"
          description="Thoughts that echo each other."
          aside={
            loading && <span aria-label="loading" className="caret h-4 w-0.5 rounded-full bg-dot" />
          }
        />

        {/* The title keeps the shared column; only the map below spreads wider (ConnectionsGraph's COLUMN). */}
        <ConnectionsGraph map={map} />
      </div>
    </main>
  );
}
