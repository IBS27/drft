import { useNavigate } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { dateLine } from "../thoughts/format";
import { useThoughtPrewarm, type HoverEvent } from "../thoughts/useThoughtPrewarm";
import {
  HALO,
  LABEL_GAP,
  LEGEND_GAP,
  MAX_SCALE,
  MIN_SCALE,
  ownName,
  pickBowRaw,
  type Box,
  type Point,
  type ViewTransform,
} from "./geometry";
import type { GraphThought } from "./groups";
import { placeLabels } from "./labels";
import { PLAIN_WEIGHT, TODAY_WEIGHT } from "./measure";
import type { Layout } from "./pack";
import type { GroupLayouts } from "./useGroupLayouts";
import { useMapLayout } from "./useMapLayout";

const NO_MAP: Layout = { nodes: [], links: [], fit: { x: 0, y: 0, scale: 1 }, bottom: 0 };

// The map itself: the groups, laid out off the page's thread
// (useGroupLayouts), are packed into the room (useMapLayout) and drawn
// here. `map` is null until the first one is ready.
export function ConnectionsGraph({ map: latest }: { map: GroupLayouts | null }) {
  const navigate = useNavigate();
  const prewarm = useThoughtPrewarm();
  const frameRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const worldRef = useRef<SVGGElement>(null);
  const pan = useRef<
    { pointerId: number; origin: Point; transform: ViewTransform; current: ViewTransform; raf?: number } | undefined
  >(undefined);
  const [dragging, setDragging] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [activeId, setActiveId] = useState<string | null>(null);
  // Set once the reader pans or zooms; until then the map stays fitted.
  const [userView, setUserView] = useState<ViewTransform | null>(null);

  // Debounce subsequent resizes (rounded to integer pixels) so dragging the
  // window border doesn't thrash worker spawns on every pixel.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let timer: number | undefined;
    let initialized = false;
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      if (!initialized) {
        initialized = true;
        setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
      }, 120);
    });
    observer.observe(frame);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, []);

  const packed = useMapLayout(latest, size.width, size.height);
  const map = packed?.map ?? null;
  const layout = packed?.layout ?? NO_MAP;
  const returnedId = map?.returnedId ?? null;
  const thoughts = useMemo(
    () => new Map<string, GraphThought>(map?.thoughts.map((thought) => [thought._id, thought])),
    [map],
  );
  const createdAt = useMemo(
    () => new Map<string, number>(map?.thoughts.map((thought) => [thought._id, thought.createdAt])),
    [map],
  );
  const view = userView ?? layout.fit;
  const viewRef = useRef(view);
  viewRef.current = view;
  const scale = view.scale;

  // The legend keeps to the page title's column (688px, 40px padding), so the
  // page has one left edge even where the map spreads wider.
  const titleX0 = (size.width - Math.min(size.width, 688)) / 2 + 40;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector("[data-overlay]") !== null) return;
      void navigate({ to: "/" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate]);

  // Native non-passive wheel listener with rAF coalescing so pinch/scroll zoom
  // never triggers React passive-listener warnings or multiple commits per frame.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    let raf: number | undefined;
    let pendingDelta = 0;
    let lastClientX = 0;
    let lastClientY = 0;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      pendingDelta += event.deltaY;
      lastClientX = event.clientX;
      lastClientY = event.clientY;
      if (raf !== undefined) return;
      raf = window.requestAnimationFrame(() => {
        raf = undefined;
        const frame = frameRef.current;
        if (!frame) return;
        const rect = frame.getBoundingClientRect();
        const cur = viewRef.current;
        const cursorX = lastClientX - rect.left;
        const cursorY = lastClientY - rect.top;
        const nextScale = Math.min(
          MAX_SCALE,
          Math.max(MIN_SCALE, cur.scale * Math.exp(-pendingDelta * 0.0012)),
        );
        pendingDelta = 0;
        const worldX = (cursorX - cur.x) / cur.scale;
        const worldY = (cursorY - cur.y) / cur.scale;
        const nextView: ViewTransform = {
          x: cursorX - worldX * nextScale,
          y: cursorY - worldY * nextScale,
          scale: nextScale,
        };
        viewRef.current = nextView;
        setUserView(nextView);
      });
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      svg.removeEventListener("wheel", onWheel);
      if (raf !== undefined) window.cancelAnimationFrame(raf);
    };
  }, [map]);

  const byId = useMemo(
    () => new Map(layout.nodes.map((node) => [node.id, node])),
    [layout.nodes],
  );
  const ownNames = useMemo(() => {
    const out = new Map<string, Box>();
    for (let i = 0; i < layout.nodes.length; i += 1) {
      const n = layout.nodes[i];
      out.set(n.id, ownName(n));
    }
    return out;
  }, [layout.nodes]);
  const degree = useMemo(() => {
    const values = new Map<string, number>();
    for (const link of layout.links) {
      values.set(link.sourceId, (values.get(link.sourceId) ?? 0) + 1);
      values.set(link.targetId, (values.get(link.targetId) ?? 0) + 1);
    }
    return values;
  }, [layout.links]);
  const neighbors = useMemo(() => {
    if (!activeId) return new Set<string>();
    const values = new Set<string>();
    for (const link of layout.links) {
      if (link.sourceId === activeId) values.add(link.targetId);
      if (link.targetId === activeId) values.add(link.sourceId);
    }
    return values;
  }, [activeId, layout.links]);
  const active = activeId && byId.has(activeId) ? thoughts.get(activeId) : undefined;

  // Precompute scaled edge paths and AABBs: depends ONLY on `scale` (not pan x/y).
  const scaledEdges = useMemo(() => {
    const list: Array<{
      id: string;
      sourceId: string;
      targetId: string;
      d: string;
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
    }> = [];
    for (let i = 0; i < layout.links.length; i += 1) {
      const link = layout.links[i];
      const source = byId.get(link.sourceId);
      const target = byId.get(link.targetId);
      if (!source || !target) continue;
      const sx = (source.x ?? 0) * scale;
      const sy = (source.y ?? 0) * scale;
      const tx0 = (target.x ?? 0) * scale;
      const ty0 = (target.y ?? 0) * scale;
      let fx: number;
      let fy: number;
      let tx: number;
      let ty: number;
      let name: Box;
      if (sx <= tx0) {
        fx = sx;
        fy = sy;
        tx = tx0;
        ty = ty0;
        name = ownNames.get(source.id) ?? ownName(source);
      } else {
        fx = tx0;
        fy = ty0;
        tx = sx;
        ty = sy;
        name = ownNames.get(target.id) ?? ownName(target);
      }
      const dx = tx - fx;
      const dy = ty - fy;
      const picked = pickBowRaw(dx, dy, name.x0, name.y0, name.y1);
      const b = picked >= 0 ? picked : 0;
      const vx = fx + b * dx;
      const vy = fy + (1 - b) * dy;
      list.push({
        id: link.id,
        sourceId: link.sourceId,
        targetId: link.targetId,
        d:
          b === 0.5
            ? `M${fx} ${fy}L${tx} ${ty}`
            : `M${fx} ${fy}Q${vx} ${vy} ${tx} ${ty}`,
        minX: fx,
        maxX: tx,
        minY: fy < ty ? fy : ty,
        maxY: fy > ty ? fy : ty,
      });
    }
    return list;
  }, [byId, layout.links, ownNames, scale]);

  // Viewport culling when zoomed into large maps (generous 360px overscan so
  // rAF DOM panning never pops elements into view before pointer-up commits).
  const cullBounds = useMemo(() => {
    if (size.width <= 0 || layout.nodes.length <= 60 || scale <= layout.fit.scale * 1.15) {
      return null;
    }
    const pad = 360;
    return {
      minX: -view.x - pad,
      minY: -view.y - pad,
      maxX: size.width - view.x + pad,
      maxY: size.height - view.y + pad,
    };
  }, [layout.fit.scale, layout.nodes.length, scale, size.height, size.width, view.x, view.y]);

  const visibleEdges = useMemo(() => {
    if (!cullBounds) return scaledEdges;
    const { minX, minY, maxX, maxY } = cullBounds;
    return scaledEdges.filter(
      (e) => e.maxX >= minX && e.minX <= maxX && e.maxY >= minY && e.minY <= maxY,
    );
  }, [cullBounds, scaledEdges]);

  const visibleNodes = useMemo(() => {
    if (!cullBounds) return layout.nodes;
    const { minX, minY, maxX, maxY } = cullBounds;
    return layout.nodes.filter((n) => {
      const x = (n.x ?? 0) * scale;
      const y = (n.y ?? 0) * scale;
      return x >= minX && x <= maxX && y >= minY && y <= maxY;
    });
  }, [cullBounds, layout.nodes, scale]);

  // Label placement depends ONLY on `scale` (never pan x/y).
  const restingLabels = useMemo(
    () =>
      placeLabels({
        nodes: layout.nodes,
        degree,
        createdAt,
        view: { scale },
        first: returnedId && byId.has(returnedId) ? [returnedId] : [],
      }),
    [byId, createdAt, degree, layout.nodes, returnedId, scale],
  );
  const labels = useMemo(() => {
    if (!activeId) return restingLabels;
    const circle = [...neighbors].sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0));
    return placeLabels({
      nodes: layout.nodes,
      degree,
      createdAt,
      view: { scale },
      first: [activeId, ...circle],
      among: restingLabels,
    });
  }, [activeId, createdAt, degree, layout.nodes, neighbors, restingLabels, scale]);

  const visibleLabels = useMemo(() => {
    const out = layout.nodes.filter((node) => {
      if (!labels.has(node.id)) return false;
      if (!cullBounds) return true;
      const x = (node.x ?? 0) * scale;
      const y = (node.y ?? 0) * scale;
      return (
        x + node.r + LABEL_GAP + node.w >= cullBounds.minX &&
        x <= cullBounds.maxX &&
        y + node.h >= cullBounds.minY &&
        y - node.h <= cullBounds.maxY
      );
    });
    if (activeId) {
      out.sort(
        (a, b) =>
          Number(a.id === activeId || neighbors.has(a.id)) -
          Number(b.id === activeId || neighbors.has(b.id)),
      );
    }
    return out;
  }, [activeId, cullBounds, labels, layout.nodes, neighbors, scale]);

  const open = useCallback(
    (id: string) => {
      void navigate({
        to: "/thought/$thoughtId",
        params: { thoughtId: id },
      });
    },
    [navigate],
  );
  const onNodeKeyDown = (event: ReactKeyboardEvent<SVGGElement>, id: string) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    open(id);
  };
  const activateNode = (id: string, hover?: HoverEvent) => {
    setActiveId(id);
    prewarm(id as Id<"thoughts">, hover);
  };

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if ((event.target as Element).closest("[data-thought-node]")) return;
    const start = viewRef.current;
    pan.current = {
      pointerId: event.pointerId,
      origin: { x: event.clientX, y: event.clientY },
      transform: start,
      current: start,
    };
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const state = pan.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const nextX = state.transform.x + event.clientX - state.origin.x;
    const nextY = state.transform.y + event.clientY - state.origin.y;
    state.current = { ...state.transform, x: nextX, y: nextY };
    // Apply pan transform directly on the <g> container via rAF: zero React
    // re-renders, zero placeLabels, zero bend recalculations while panning.
    if (state.raf !== undefined) return;
    state.raf = window.requestAnimationFrame(() => {
      state.raf = undefined;
      if (worldRef.current) {
        worldRef.current.setAttribute("transform", `translate(${state.current.x} ${state.current.y})`);
      }
    });
  };
  const onPointerUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    const state = pan.current;
    if (!state || state.pointerId !== event.pointerId) return;
    if (state.raf !== undefined) window.cancelAnimationFrame(state.raf);
    pan.current = undefined;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (state.current.x !== state.transform.x || state.current.y !== state.transform.y) {
      viewRef.current = state.current;
      setUserView(state.current);
    } else if (worldRef.current) {
      worldRef.current.setAttribute(
        "transform",
        `translate(${state.transform.x} ${state.transform.y})`,
      );
    }
  };

  const activeDate = useMemo(
    () => (active ? dateLine(active.createdAt, Date.now()) : ""),
    [active],
  );

  return (
    <div
      ref={frameRef}
      className="relative min-h-0 flex-1 overflow-hidden"
    >
      {map === null || map.thoughts.length === 0 ? (
        <div className="flex h-full items-center justify-center pb-20 text-[14px] text-pl">
          {map === null ? <span className="caret h-5 w-0.5 rounded-full bg-dot" /> : "No thoughts yet"}
        </div>
      ) : (
        <>
          <svg
            ref={svgRef}
            width={size.width}
            height={size.height}
            viewBox={`0 0 ${size.width} ${size.height}`}
            className={`block size-full touch-none ${dragging ? "cursor-grabbing" : "cursor-grab"}`}
            aria-label="connections between all thoughts"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            <g ref={worldRef} transform={`translate(${view.x} ${view.y})`}>
              <g aria-hidden="true" className="pointer-events-none">
                {visibleEdges.map((edge) => {
                  const near = activeId === edge.sourceId || activeId === edge.targetId;
                  return (
                    <path
                      key={edge.id}
                      d={edge.d}
                      fill="none"
                      className={`transition-[stroke,opacity] duration-200 ${
                        near ? "stroke-mut" : activeId ? "map-edge opacity-40" : "map-edge"
                      }`}
                      strokeWidth={1}
                    />
                  );
                })}
              </g>

              {visibleNodes.map((node) => {
                const selected = node.id === activeId;
                const near = selected || neighbors.has(node.id);
                const connected = degree.get(node.id) ?? 0;
                const x = (node.x ?? 0) * scale;
                const y = (node.y ?? 0) * scale;
                const returned = node.id === returnedId;
                const thought = thoughts.get(node.id);
                const resting = thought?.status === "resting";
                return (
                  <g
                    key={node.id}
                    data-thought-node
                    role="link"
                    tabIndex={0}
                    aria-label={`${thought?.text ?? ""}, ${connected} connection${connected === 1 ? "" : "s"}${resting ? ", set down" : ""}`}
                    className={`cursor-pointer outline-none transition-opacity duration-200 ${activeId && !near ? "opacity-25" : ""}`}
                    onPointerEnter={(e) => activateNode(node.id, e)}
                    onPointerLeave={() => setActiveId(null)}
                    onFocus={() => activateNode(node.id)}
                    onBlur={() => setActiveId(null)}
                    onClick={() => open(node.id)}
                    onKeyDown={(event) => onNodeKeyDown(event, node.id)}
                    transform={`translate(${x} ${y})`}
                  >
                    <circle r={16} fill="transparent" />
                    {selected && <circle r={node.r + 6} className="fill-ink/10" />}
                    {returned && !selected && <circle r={node.r + 5} className="fill-dot/15" />}
                    <circle
                      r={resting ? node.r - 0.6 : node.r}
                      className={
                        returned
                          ? "fill-dot stroke-pg"
                          : resting
                            ? `fill-pg ${selected ? "stroke-ink" : "stroke-faint"}`
                            : selected
                              ? "fill-ink stroke-pg"
                              : "fill-mut stroke-pg"
                      }
                      strokeWidth={resting ? 1.25 : 1.5}
                    />
                  </g>
                );
              })}

              {/* Names sit above every dot and line; the ones in hand on top. */}
              <g aria-hidden="true" className="pointer-events-none">
                {visibleLabels.map((node) => {
                  const selected = node.id === activeId;
                  const near = selected || neighbors.has(node.id);
                  const { voice } = node;
                  const first = -((node.lines.length - 1) * voice.leading) / 2;
                  const textX = node.r + LABEL_GAP;
                  const x = (node.x ?? 0) * scale;
                  const y = (node.y ?? 0) * scale;
                  return (
                    <text
                      key={node.id}
                      transform={`translate(${x} ${y})`}
                      dominantBaseline="central"
                      paintOrder="stroke"
                      strokeWidth={HALO}
                      strokeLinejoin="round"
                      fontSize={voice.size}
                      fontWeight={node.id === returnedId ? TODAY_WEIGHT : PLAIN_WEIGHT}
                      className={`stroke-pg transition-[fill,opacity] duration-200 ${near || node.id === returnedId ? "fill-ink" : "fill-pt"} ${activeId && !near ? "opacity-40" : ""}`}
                    >
                      {node.lines.map((line, i) => (
                        <tspan key={i} x={textX} y={first + i * voice.leading}>
                          {line}
                        </tspan>
                      ))}
                    </text>
                  );
                })}
              </g>
            </g>
          </svg>

          {!active && (
            <div
              className="pointer-events-none absolute"
              style={{ top: layout.bottom + LEGEND_GAP, left: titleX0, width: size.width - 2 * titleX0 }}
            >
              <div className="flex items-center justify-between gap-6 text-[13px] leading-5 text-pl">
                <p className="flex items-center gap-4">
                  {returnedId && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="inline-block size-2 rounded-full bg-dot" />
                      Back today
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block size-2 rounded-full bg-mut" />
                    Kept
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block size-2 rounded-full border-[1.5px] border-faint" />
                    Set down
                  </span>
                </p>
                <p>Point to preview · click to open · scroll to zoom</p>
              </div>
            </div>
          )}
          {active && (
            <div
              aria-live="polite"
              className="pointer-events-none absolute bottom-7 left-1/2 w-[min(600px,70%)] -translate-x-1/2 rounded-[16px] bg-scr/95 px-6 py-4 text-center shadow-lift ring-1 ring-line ring-inset backdrop-blur"
            >
              <div className="text-[13px] text-pl first-letter:uppercase">
                {activeDate}
                {active.status === "resting" && ", set down"}
              </div>
              <div className="mt-2 max-h-24 overflow-hidden whitespace-pre-wrap text-[18px] leading-relaxed tracking-[-0.01em] text-ink">
                {active.text}
              </div>
              <div className="mt-2 text-[12.5px] text-pl">
                {degree.get(active._id) ?? 0} connection
                {(degree.get(active._id) ?? 0) === 1 ? "" : "s"}. Click to open.
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
