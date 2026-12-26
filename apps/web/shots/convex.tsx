// Stands in for convex/react in the shots build (vite.shots.config.ts):
// queries answer at once from fixtures.ts, writes go nowhere.
import { getFunctionName, type FunctionReference } from "convex/server";
import type { ReactNode } from "react";
import { answer } from "./fixtures";

const signedIn = !new URLSearchParams(window.location.search).has("signin");
const auth = { isLoading: false, isAuthenticated: signedIn, isRefreshing: false };

// One object per query and arguments, as Convex gives: effects depend on it.
const answers = new Map<string, unknown>();
function ask(query: FunctionReference<"query">, args: Record<string, unknown>): unknown {
  const name = getFunctionName(query);
  const key = name + JSON.stringify(args);
  if (!answers.has(key)) answers.set(key, answer(name, args));
  return answers.get(key);
}

type Args = Record<string, unknown> | "skip";

export class ConvexReactClient {}
export const ConvexProviderWithAuth = ({ children }: { children: ReactNode }) => children;
export const useConvexAuth = () => auth;
export const useQuery = (query: FunctionReference<"query">, args: Args = {}) =>
  args === "skip" ? undefined : ask(query, args);

const nothingMore = () => {};
const loading = { results: [], status: "LoadingFirstPage", loadMore: nothingMore };
const paginated = new Map<unknown, unknown>();
export function usePaginatedQuery(query: FunctionReference<"query">, args: Args) {
  if (args === "skip") return loading;
  const results = ask(query, args);
  if (!paginated.has(results)) {
    paginated.set(results, { results, status: "Exhausted", loadMore: nothingMore });
  }
  return paginated.get(results);
}

const write = Object.assign(async () => null, { withOptimisticUpdate: () => write });
export const useMutation = () => write;
export const useAction = () => write;

const client = {
  prewarmQuery: () => {},
  watchQuery: (query: FunctionReference<"query">, args: Record<string, unknown> = {}) => ({
    localQueryResult: () => ask(query, args),
    onUpdate: () => () => {},
  }),
};
export const useConvex = () => client;
