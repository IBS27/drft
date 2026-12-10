import { lazy, Suspense } from "react";

const LazyAnalytics = lazy(() =>
  import("@vercel/analytics/react").then((m) => ({ default: m.Analytics })),
);

export function DeferredAnalytics() {
  return (
    <Suspense fallback={null}>
      <LazyAnalytics />
    </Suspense>
  );
}
