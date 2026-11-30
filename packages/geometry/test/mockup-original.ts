/**
 * The mockup's original check code (plans/roomfit-mockup.html, lines ~369–472 and 732), ported verbatim apart from
 * types and passing ROOM / items explicitly instead of reading globals. Used only to derive expected values.
 * `Math.random()` in findSpots' score is replaced by a seeded value so runs are repeatable.
 */

export interface MRoom {
  W: number;
  D: number;
  H: number;
  door: { x0: number; x1: number };
  win: { y0: number; y1: number };
}
export interface MItem {
  id: string;
  name: string;
  kind: string;
  w: number;
  d: number;
  h: number;
  x: number;
  y: number;
  rot: number;
  conf?: number;
}
export interface MRect {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

export const ROOM: MRoom = { W: 4.2, D: 3.6, H: 2.5, door: { x0: 0.5, x1: 1.31 }, win: { y0: 1.0, y1: 2.2 } };
export const START: MItem[] = [
  { id: "bed", name: "Bed", kind: "bed", w: 1.52, d: 2.03, h: 0.95, x: 2.85, y: 1.015, rot: 0, conf: 0.97 },
  { id: "desk", name: "Desk", kind: "desk", w: 1.4, d: 0.7, h: 0.75, x: 0.7, y: 0.35, rot: 0, conf: 0.94 },
  { id: "chair", name: "Desk chair", kind: "chair", w: 0.55, d: 0.55, h: 0.95, x: 0.7, y: 0.98, rot: 180, conf: 0.72 },
  { id: "ward", name: "Wardrobe", kind: "wardrobe", w: 1.2, d: 0.6, h: 1.95, x: 3.4, y: 3.15, rot: 180, conf: 0.91 },
  { id: "shelf", name: "Bookshelf", kind: "bookshelf", w: 0.8, d: 0.3, h: 1.8, x: 0.25, y: 3.0, rot: 270, conf: 0.76 },
  { id: "ns", name: "Nightstand", kind: "nightstand", w: 0.45, d: 0.4, h: 0.55, x: 3.975, y: 0.2, rot: 0, conf: 0.88 },
];

export function mockup(ROOM: MRoom) {
  const fp = (it: MItem) => (it.rot % 180 ? { w: it.d, d: it.w } : { w: it.w, d: it.d });
  function R(it: MItem): MRect {
    const f = fp(it);
    return { x0: it.x - f.w / 2, x1: it.x + f.w / 2, y0: it.y - f.d / 2, y1: it.y + f.d / 2 };
  }
  const ov = (a: MRect, b: MRect, e = 0.005) => a.x0 < b.x1 - e && b.x0 < a.x1 - e && a.y0 < b.y1 - e && b.y0 < a.y1 - e;
  const doorZone = (): MRect => ({ x0: ROOM.door.x0, x1: ROOM.door.x1, y0: ROOM.D - (ROOM.door.x1 - ROOM.door.x0), y1: ROOM.D });
  const winZone = (): MRect => ({ x0: 0, x1: 0.45, y0: ROOM.win.y0, y1: ROOM.win.y1 });
  function problems(it: MItem, list: MItem[]) {
    const r = R(it),
      p: { lvl: string; t: string }[] = [];
    if (r.x0 < -0.005 || r.y0 < -0.005 || r.x1 > ROOM.W + 0.005 || r.y1 > ROOM.D + 0.005) p.push({ lvl: "bad", t: "goes through a wall" });
    list.forEach((o) => {
      if (o !== it && o.id !== it.id && ov(r, R(o))) p.push({ lvl: "bad", t: "overlaps the " + o.name.toLowerCase() });
    });
    if (ov(r, doorZone())) p.push({ lvl: "bad", t: "blocks the door from opening" });
    if (it.h > 1.1 && ov(r, winZone())) p.push({ lvl: "warn", t: "covers part of the window" });
    return p;
  }
  function touching(r: MRect) {
    const t: string[] = [];
    if (r.y0 < 0.02) t.push("top");
    if (r.y1 > ROOM.D - 0.02) t.push("bottom");
    if (r.x0 < 0.02) t.push("left");
    if (r.x1 > ROOM.W - 0.02) t.push("right");
    return t;
  }

  const G = 0.05,
    CLR = 0.25;
  function reach(list: MItem[]) {
    const nx = Math.round(ROOM.W / G),
      ny = Math.round(ROOM.D / G),
      blocked = new Uint8Array(nx * ny),
      seen = new Uint8Array(nx * ny);
    const rs = list.map(R);
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const x = (i + 0.5) * G,
          y = (j + 0.5) * G;
        if (x < CLR || y < CLR || x > ROOM.W - CLR || y > ROOM.D - CLR) {
          blocked[j * nx + i] = 1;
          continue;
        }
        for (const r of rs) {
          if (x > r.x0 - CLR && x < r.x1 + CLR && y > r.y0 - CLR && y < r.y1 + CLR) {
            blocked[j * nx + i] = 1;
            break;
          }
        }
      }
    const si = Math.floor((ROOM.door.x0 + ROOM.door.x1) / 2 / G),
      sj = Math.floor((ROOM.D - 0.4) / G),
      q: number[] = [];
    if (!blocked[sj * nx + si]) {
      seen[sj * nx + si] = 1;
      q.push(sj * nx + si);
    }
    while (q.length) {
      const c = q.pop()!,
        i = c % nx,
        j = (c / nx) | 0;
      for (const [di, dj] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const a = i + di,
          b = j + dj;
        if (a < 0 || b < 0 || a >= nx || b >= ny) continue;
        const k = b * nx + a;
        if (!blocked[k] && !seen[k]) {
          seen[k] = 1;
          q.push(k);
        }
      }
    }
    let count = 0;
    for (let k = 0; k < seen.length; k++) count += seen[k]!;
    const unreached: MItem[] = [];
    list.forEach((it, idx) => {
      const r = rs[idx]!;
      let ok = false;
      const lim = CLR + 0.13;
      for (let j = 0; j < ny && !ok; j++)
        for (let i = 0; i < nx; i++) {
          if (!seen[j * nx + i]) continue;
          const x = (i + 0.5) * G,
            y = (j + 0.5) * G;
          const dx = Math.max(r.x0 - x, 0, x - r.x1),
            dy = Math.max(r.y0 - y, 0, y - r.y1);
          if (Math.hypot(dx, dy) <= lim) {
            ok = true;
            break;
          }
        }
      if (!ok) unreached.push(it);
    });
    return { seen, nx, ny, open: count * G * G, unreached, startOk: count > 0 };
  }

  function findSpots(w: number, d: number, h: number, list: MItem[], random: () => number = () => 0.25) {
    const cands: { r: MRect; rot: number; t: string[]; score: number }[] = [];
    for (const rot of [0, 90]) {
      const fw = rot ? d : w,
        fd = rot ? w : d;
      const xs: number[] = [],
        ys: number[] = [];
      for (let v = 0; v + fw <= ROOM.W + 1e-6; v += 0.05) xs.push(v);
      xs.push(ROOM.W - fw);
      for (let v = 0; v + fd <= ROOM.D + 1e-6; v += 0.05) ys.push(v);
      ys.push(ROOM.D - fd);
      for (const x0 of xs)
        for (const y0 of ys) {
          if (x0 < -1e-6 || y0 < -1e-6) continue;
          const r = { x0, y0, x1: x0 + fw, y1: y0 + fd };
          if (list.some((o) => ov(r, R(o), -0.02))) continue;
          if (ov(r, doorZone(), -0.05)) continue;
          if (h > 1.1 && ov(r, winZone())) continue;
          const t = touching(r),
            longX = fw >= fd;
          const along = t.some((k) => (longX ? k === "top" || k === "bottom" : k === "left" || k === "right"));
          const score = (along ? 20 : 0) + t.length * 4;
          if (!along && h > 1.1) continue;
          cands.push({ r, rot, t, score: score + random() * 0.5 });
        }
    }
    cands.sort((a, b) => b.score - a.score);
    const out: (MItem & { wall: string | undefined; score: number })[] = [];
    for (const c of cands) {
      if (out.length >= 3) break;
      const cx = (c.r.x0 + c.r.x1) / 2,
        cy = (c.r.y0 + c.r.y1) / 2;
      if (out.some((o) => ov(c.r, R(o), -0.15))) continue;
      const t = c.t;
      let rot = c.rot ? 90 : 0;
      if (t.includes("top")) rot = c.rot ? 90 : 0;
      const facing: Record<string, number> = { top: 0, bottom: 180, left: 270, right: 90 };
      const wall = t.find((k) => (k === "top" || k === "bottom" ? !c.rot : c.rot)) || t[0];
      if (wall) rot = facing[wall]!;
      const it: MItem = { id: "new", name: "x", kind: "other", w, d, h, x: cx, y: cy, rot };
      if (fp(it).w.toFixed(3) !== (c.r.x1 - c.r.x0).toFixed(3)) it.rot = (rot + 90) % 360;
      const rs = reach([...list, it]);
      if (rs.unreached.length) continue;
      out.push({ ...it, wall, score: c.score });
    }
    return out;
  }

  function checksFor(items: MItem[]) {
    const r = reach(items),
      c: { x?: number; t: string }[] = [];
    const bad = items.flatMap((it) =>
      problems(it, items)
        .filter((p) => p.lvl === "bad")
        .map((p) => `${it.name} ${p.t}`),
    );
    c.push(bad.length ? { x: 1, t: bad[0]! } : { t: "Nothing overlaps" });
    c.push(items.some((it) => ov(R(it), doorZone())) ? { x: 1, t: "Door is blocked" } : { t: "Door opens fully" });
    c.push(r.unreached.length ? { x: 1, t: "Some items can’t be reached" } : { t: `Walkway to everything (open floor)` });
    return c;
  }

  return { fp, R, ov, doorZone, winZone, problems, touching, reach, findSpots, checksFor };
}
