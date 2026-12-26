import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import { customIconId, t } from "@nibloft/shared";
import { restOn } from "../lib/prefetch";
import { graphQuery } from "../lib/queries";
import { pageTitle } from "../lib/tree";

interface Node extends SimulationNodeDatum {
  id: string;
  title: string;
  icon: string | null;
  kind: string;
  degree: number;
}
type Link = SimulationLinkDatum<Node> & { kind: "child" | "link" };
type ClientPoint = Pick<PointerEvent, "clientX" | "clientY">;
type Point = { x: number; y: number };

const radius = (n: Node) => 5 + Math.sqrt(n.degree) * 2.5;

/** Every page as a dot, and the links between them, as in Obsidian. A click opens the page. */
export function GraphPage() {
  const graph = useQuery(graphQuery);
  const [children, setChildren] = useState(true);
  const [orphans, setOrphans] = useState(true);
  const data = useMemo(() => {
    if (!graph.data) return null;
    const links = graph.data.links.filter((l) => children || l.kind === "link");
    const degree = new Map<string, number>();
    for (const l of links) for (const id of [l.source, l.target]) degree.set(id, (degree.get(id) ?? 0) + 1);
    const nodes: Node[] = graph.data.nodes.filter((n) => orphans || degree.has(n.id)).map((n) => ({ ...n, degree: degree.get(n.id) ?? 0 }));
    return { nodes, links: links.map((l) => ({ ...l })) as Link[] };
  }, [graph.data, children, orphans]);

  return (
    <div className="flex h-[calc(100dvh-3.25rem)] flex-col md:h-dvh">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-(--nt-gutter) pt-6 pb-3">
        <h1 className="mr-auto text-2xl font-bold">{t("graph.title")}</h1>
        <label className="flex items-center gap-1.5 text-sm text-neutral-600 dark:text-neutral-300">
          <input type="checkbox" className="h-4 w-4 accent-blue-600" checked={children} onChange={(e) => setChildren(e.target.checked)} />
          {t("graph.children")}
        </label>
        <label className="flex items-center gap-1.5 text-sm text-neutral-600 dark:text-neutral-300">
          <input type="checkbox" className="h-4 w-4 accent-blue-600" checked={orphans} onChange={(e) => setOrphans(e.target.checked)} />
          {t("graph.orphans")}
        </label>
      </div>
      <p className="px-(--nt-gutter) pb-2 text-xs text-neutral-500">{t("graph.help")}</p>
      <div className="relative min-h-0 flex-1">
        {data ? <GraphCanvas nodes={data.nodes} links={data.links} /> : <p className="px-(--nt-gutter) text-sm text-neutral-500">{t("common.loading")}</p>}
      </div>
    </div>
  );
}

function GraphCanvas({ nodes, links }: { nodes: Node[]; links: Link[] }) {
  const navigate = useNavigate();
  const canvas = useMemo(() => graphCanvasRef(nodes, links, navigate), [nodes, links, navigate]);
  return <canvas ref={canvas} className="absolute inset-0 cursor-grab touch-none" data-graph aria-label={t("graph.title")} />;
}

export function graphCanvasRef(nodes: Node[], links: Link[], navigate: (path: string) => void) {
  return (el: HTMLCanvasElement | null) => {
    if (!el) return;
    const ctx = el.getContext("2d")!;
    const view = { x: 0, y: 0, k: 1 };
    let width = 0;
    let height = 0;
    let hover: Node | null = null;
    let dragging: Node | null = null;
    const pointers = new Map<number, ClientPoint>();
    let pinch: { distance: number; anchor: Point; k: number } | null = null;
    let tap: ClientPoint | null = null;
    // Until the reader moves or zooms, the view keeps the whole graph in sight.
    let touched = false;
    function fit() {
      if (!nodes.length || !width) return;
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const n of nodes) [x0, y0, x1, y1] = [Math.min(x0, n.x!), Math.min(y0, n.y!), Math.max(x1, n.x!), Math.max(y1, n.y!)];
      const k = Math.min(2.2, Math.max(0.2, Math.min((width - 120) / (x1 - x0 || 1), (height - 80) / (y1 - y0 || 1))));
      view.k = k;
      view.x = (-(x0 + x1) / 2) * k;
      view.y = (-(y0 + y1) / 2) * k;
    }
    const neighbours = new Map<string, Set<string>>();
    for (const l of links) {
      const s = l.source as string;
      const d = l.target as string;
      if (!neighbours.has(s)) neighbours.set(s, new Set());
      if (!neighbours.has(d)) neighbours.set(d, new Set());
      neighbours.get(s)!.add(d);
      neighbours.get(d)!.add(s);
    }
    // Uploaded icons are drawn as images once loaded.
    const images = new Map<string, HTMLImageElement>();
    for (const n of nodes) {
      const id = customIconId(n.icon);
      if (id && !images.has(n.id)) {
        const img = new Image();
        img.src = `/api/icons/${id}/image`;
        img.onload = () => draw();
        images.set(n.id, img);
      }
    }

    const sim = forceSimulation<Node>(nodes)
      .force(
        "link",
        forceLink<Node, Link>(links)
          .id((n) => n.id)
          .distance((l) => (l.kind === "child" ? 40 : 70))
          .strength(0.4),
      )
      .force("charge", forceManyBody().strength(-120))
      .force("center", forceCenter(0, 0))
      .force("x", forceX(0).strength(0.04))
      .force("y", forceY(0).strength(0.04))
      .force(
        "collide",
        forceCollide<Node>().radius((n) => radius(n) + 2),
      )
      .on("tick", () => {
        if (!touched && sim.alpha() < 0.3) fit();
        draw();
      });

    const dark = () => document.documentElement.classList.contains("dark");
    // Hovering fades the highlight in and out rather than switching it at once.
    const fade = new Map<object, { a: number; h: number; la: number }>();
    const state = (key: object, a: number, la = 0) => {
      let st = fade.get(key);
      if (!st) fade.set(key, (st = { a, h: 0, la }));
      return st;
    };
    let last = performance.now();
    let frame = 0;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    function draw() {
      const now = performance.now();
      // At most one frame's worth: the first frame after a pause starts the fade, not ends it.
      const step = reduced ? 1 : 1 - Math.exp(-Math.min(now - last, 34) / 120);
      last = now;
      let settled = true;
      const ease = (from: number, to: number) => {
        const next = from + (to - from) * step;
        if (Math.abs(to - next) > 0.005) {
          settled = false;
          return next;
        }
        return to;
      };

      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.translate(width / 2 + view.x, height / 2 + view.y);
      ctx.scale(view.k, view.k);
      const d = dark();
      const near = hover ? neighbours.get(hover.id) : null;
      const lit = (n: Node) => !hover || n === hover || !!near?.has(n.id);
      const DIM = 0.3;

      for (const l of links) {
        const s = l.source as Node;
        const e = l.target as Node;
        const on = !!hover && (s === hover || e === hover);
        const st = state(l, 1);
        st.a = ease(st.a, hover && !on ? DIM : 1);
        st.h = ease(st.h, on ? 1 : 0);
        ctx.lineWidth = (1 + 0.6 * st.h) / Math.sqrt(view.k);
        if (l.kind === "child") ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(s.x!, s.y!);
        ctx.lineTo(e.x!, e.y!);
        ctx.globalAlpha = st.a * (1 - st.h);
        ctx.strokeStyle = d ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.2)";
        ctx.stroke();
        if (st.h > 0) {
          ctx.globalAlpha = st.h;
          ctx.strokeStyle = "#2383e2";
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }
      for (const n of nodes) {
        const r = radius(n);
        const st = state(n, 1);
        st.a = ease(st.a, lit(n) ? 1 : DIM);
        st.h = ease(st.h, n === hover ? 1 : 0);
        ctx.beginPath();
        ctx.arc(n.x!, n.y!, r, 0, Math.PI * 2);
        ctx.globalAlpha = st.a;
        ctx.fillStyle = n.kind === "database" ? (d ? "#7aa7d9" : "#5b8fc7") : d ? "#a3a3a3" : "#8a8a8a";
        ctx.fill();
        if (st.h > 0) {
          ctx.globalAlpha = st.a * st.h;
          ctx.fillStyle = "#2383e2";
          ctx.fill();
        }
        const img = images.get(n.id);
        if (img?.complete && img.naturalWidth) {
          ctx.globalAlpha = st.a;
          ctx.drawImage(img, n.x! - r, n.y! - r, r * 2, r * 2);
        }
      }
      // Titles: of the big dots, of all in a small graph or once zoomed in, and of the hovered page's neighbours.
      ctx.font = `${12 / view.k}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const n of nodes) {
        const usual = nodes.length <= 80 || view.k > 1.4 || n.degree >= 6;
        const st = state(n, 1);
        st.la = ease(st.la, hover ? (lit(n) ? 1 : usual ? DIM : 0) : usual ? 1 : 0);
        if (st.la <= 0.01) continue;
        ctx.globalAlpha = st.la;
        ctx.fillStyle = d ? "#e5e5e5" : "#262626";
        const emoji = n.icon && !customIconId(n.icon) ? `${n.icon} ` : "";
        ctx.fillText(emoji + pageTitle(n.title), n.x!, n.y! + radius(n) + 3 / view.k);
      }
      ctx.globalAlpha = 1;
      if (!settled && !frame) frame = requestAnimationFrame(() => ((frame = 0), draw()));
    }

    const resize = () => {
      const rect = el.parentElement!.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
      const dpr = window.devicePixelRatio || 1;
      el.width = width * dpr;
      el.height = height * dpr;
      el.style.width = `${width}px`;
      el.style.height = `${height}px`;
      draw();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el.parentElement!);
    resize();

    const local = (e: ClientPoint) => {
      const rect = el.getBoundingClientRect();
      return { x: e.clientX - rect.left - width / 2, y: e.clientY - rect.top - height / 2 };
    };
    const world = (p: Point) => ({ x: (p.x - view.x) / view.k, y: (p.y - view.y) / view.k });
    const zoom = (point: Point, anchor: Point, k: number) => {
      view.k = Math.min(4, Math.max(0.2, k));
      view.x = point.x - anchor.x * view.k;
      view.y = point.y - anchor.y * view.k;
      draw();
    };
    const nodeAt = (e: ClientPoint) => {
      const p = world(local(e));
      let best: Node | null = null;
      for (const n of nodes) {
        const r = radius(n) + 3 / view.k;
        if ((n.x! - p.x) ** 2 + (n.y! - p.y) ** 2 <= r * r) best = n;
      }
      return best;
    };

    const release = () => {
      if (!dragging) return;
      dragging.fx = dragging.fy = null;
      dragging = null;
      tap = null;
      sim.alphaTarget(0);
    };
    const fingers = () => {
      const [a, b] = pointers.values();
      const midpoint = local({ clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 });
      return { midpoint, distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
    };
    const startPinch = () => {
      const { midpoint, distance } = fingers();
      pinch = { distance: distance || 1, anchor: world(midpoint), k: view.k };
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      el.setPointerCapture(e.pointerId);
      const point = { clientX: e.clientX, clientY: e.clientY };
      pointers.set(e.pointerId, point);
      touched = true;
      if (pointers.size >= 2) {
        release();
        if (pointers.size === 2) startPinch();
        return;
      }
      const n = nodeAt(e);
      if (n) {
        dragging = n;
        tap = point;
        n.fx = n.x;
        n.fy = n.y;
        sim.alphaTarget(0.3).restart();
      }
    };
    // Allow a little finger jitter on a tap, but never turn a drag back into a tap.
    const isTap = (e: PointerEvent) => tap && Math.hypot(e.clientX - tap.clientX, e.clientY - tap.clientY) <= (e.pointerType === "touch" ? 5 : 0);
    const onMove = (e: PointerEvent) => {
      const previous = pointers.get(e.pointerId);
      if (!previous) {
        if (pointers.size || e.pointerType === "touch") return;
        const n = nodeAt(e);
        if (n !== hover) {
          hover = n;
          el.style.cursor = n ? "pointer" : "grab";
          restOn(n && `/page/${n.id}`);
          draw();
        }
        return;
      }
      pointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
      if (pinch) {
        // Keep the original graph point under the moving midpoint, even at the zoom limits.
        const { midpoint, distance } = fingers();
        zoom(midpoint, pinch.anchor, (pinch.k * distance) / pinch.distance);
      } else if (dragging) {
        if (isTap(e)) return;
        tap = null;
        const p = world(local(e));
        dragging.fx = p.x;
        dragging.fy = p.y;
      } else {
        view.x += e.clientX - previous.clientX;
        view.y += e.clientY - previous.clientY;
        draw();
      }
    };
    const onUp = (e: PointerEvent) => {
      if (e.type === "lostpointercapture" && el.hasPointerCapture(e.pointerId)) return;
      if (!pointers.delete(e.pointerId)) return;
      if (pinch) {
        // Rebase a replacement pair. A lone finger continues panning from its last position.
        if (pointers.size >= 2) startPinch();
        else pinch = null;
        return;
      }
      const open = e.type === "pointerup" && isTap(e) ? dragging : null;
      release();
      if (open) navigate(`/page/${open.id}`);
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      touched = true;
      const point = local(e);
      zoom(point, world(point), view.k * Math.exp(-e.deltaY * 0.0015));
    };
    // Some mobile browsers still zoom the document despite touch-action: none.
    const onTouch = (e: TouchEvent) => {
      if (e.cancelable && (e.type === "touchmove" || e.touches.length > 1)) e.preventDefault();
    };
    const onGesture = (e: Event) => e.preventDefault();
    const onLeave = () => {
      if (hover && !dragging) {
        hover = null;
        draw();
      }
    };
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
    el.addEventListener("lostpointercapture", onUp);
    el.addEventListener("pointerleave", onLeave);
    el.addEventListener("touchstart", onTouch, { passive: false });
    el.addEventListener("touchmove", onTouch, { passive: false });
    el.addEventListener("gesturestart", onGesture);
    el.addEventListener("gesturechange", onGesture);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      release();
      cancelAnimationFrame(frame);
      sim.stop();
      observer.disconnect();
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
      el.removeEventListener("lostpointercapture", onUp);
      el.removeEventListener("pointerleave", onLeave);
      el.removeEventListener("touchstart", onTouch);
      el.removeEventListener("touchmove", onTouch);
      el.removeEventListener("gesturestart", onGesture);
      el.removeEventListener("gesturechange", onGesture);
      el.removeEventListener("wheel", onWheel);
    };
  };
}
