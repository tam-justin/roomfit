import { Component, Fragment, Suspense, useEffect, useMemo, useRef, type ReactNode } from "react";
import { Box } from "lucide-react";
import { Canvas, useFrame, type ThreeEvent } from "@react-three/fiber";
import { ContactShadows, Line, OrbitControls, useGLTF } from "@react-three/drei";
import * as THREE from "three";
import type { Item, Room } from "@roomfit/schema";
import { isHeadboardOf } from "@roomfit/geometry";
import {
  add,
  DOOR,
  dist,
  doorParts,
  interiorNormal,
  openingSpan,
  roomBounds,
  scale as vscale,
  sub,
  unit,
  wallFor,
  wallOutline,
  wallEndExtensions,
  wallPieces,
  itemCorners,
  type DoorParts,
  type V,
} from "../../lib/roomGeometry";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { hasWebGL } from "./webgl";
import { MODEL_FILES, MODEL_YAW, modelUrl } from "./models";
import type { Candidate } from "../plan/FloorPlan";
import { headingQuarterTurns } from "../editor/itemKeys";

/**
 * 3D view of a room. Floor (x, y) metres with Z up map to three.js as
 * (x, height, −y): see lib/roomGeometry.ts. An item's angle θ is rotation.y = θ.
 */
export interface Room3DProps {
  room: Room;
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
  theme: "light" | "dark";
  className?: string;
  /** Worst live problem per item id: tints the item red (bad) or amber (warn). */
  itemLevels?: Record<string, "bad" | "warn">;
  /** Will-it-fit ghosts, drawn as translucent boxes. */
  candidates?: Candidate[];
  /** Door leaves open (~70°, default) or shut in their frames. */
  doorsOpen?: boolean;
  /** Told when the scene fails to show (false) and when Try again brings it back (true). */
  onShownChange?: (shown: boolean) => void;
  /** Told which way the camera faces on the plan, in 90° turns counter-clockwise from north (0–3), when it changes. */
  onHeadingChange?: (quarterTurns: number) => void;
}

const WALL_T = 0.1;
const CURB = 0.06; // fraction of full height kept when a wall is cut away

const PALETTE = {
  light: { bg: "#e9edeb", floor: "#e4e0d8", wall: "#fbfcfb", glass: "#a9c6d6", mirror: "#c9d8e0", box: "#d8dfdc", accent: "#1d6b5f", warn: "#c27a12", bad: "#c4402f", doorLeaf: "#f3efe6", doorFrame: "#d8cfbf", handle: "#8a8f8c" },
  dark: { bg: "#0c1110", floor: "#2a2f2d", wall: "#c9d1ce", glass: "#5e8aa3", mirror: "#8fa6b2", box: "#56625e", accent: "#5cc2ae", warn: "#f0b44c", bad: "#f07b6c", doorLeaf: "#c4bfb3", doorFrame: "#a39b8c", handle: "#5f6563" },
};

/** Floor point (+ height) → three.js position. */
const to3 = (p: V, h = 0): [number, number, number] => [p[0], h, -p[1]];

export default function Room3D({ room, selectedId = null, onSelect, theme, className, itemLevels, candidates, doorsOpen = true, onShownChange, onHeadingChange }: Room3DProps) {
  const colors = PALETTE[theme];
  // Frame by the walls, as the plan does: item corners would move the orbit target (a camera jolt) every time a
  // piece at the room's edge is turned or nudged. Items count only when there aren't enough walls to frame by.
  const framingItems = room.walls.length >= 3 ? null : room.items;
  const b = useMemo(() => roomBounds({ walls: room.walls, items: framingItems ?? [] }), [room.walls, framingItems]);
  // Beds with a headboard item right behind their head end are drawn without the model's own headboard.
  const headless = useMemo(() => {
    const hbs = room.items.filter((i) => i.type === "headboard");
    return new Set(room.items.filter((i) => i.type === "bed" && hbs.some((h) => isHeadboardOf(i, h))).map((i) => i.id));
  }, [room.items]);
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  const span = Math.max(b.maxX - b.minX, b.maxY - b.minY, 2);
  const target: [number, number, number] = [cx, 0.4, -cy];
  // Camera from the south at 55° elevation, far enough to frame the room: the
  // plan's "up" (north, floor +y) points away from the viewer, as in the 2D view.
  const FOV = 40;
  const distance = (span / (2 * Math.tan(((FOV / 2) * Math.PI) / 180))) * 1.35;
  const elev = (55 * Math.PI) / 180;
  const camPos: [number, number, number] = [cx, distance * Math.sin(elev), -cy + distance * Math.cos(elev)];

  if (!hasWebGL()) {
    return (
      <div className={cn("grid place-items-center bg-[var(--plan-bg)] p-6", className)} data-testid="room-3d">
        <ViewMessage title="3D view needs WebGL, which this browser has turned off." detail="The floor plan still works: switch back to Plan." />
      </div>
    );
  }

  return (
    <div className={className} data-testid="room-3d">
      {/* Anything that breaks the scene (a lost GPU, a blocked context, a bad model) keeps the page alive. */}
      <SceneBoundary onShownChange={onShownChange}>
        <Canvas
          shadows
          dpr={[1, 2]}
          camera={{ position: camPos, fov: FOV, near: 0.05, far: 200 }}
          onPointerMissed={() => onSelect?.(null)}
        >
          <color attach="background" args={[colors.bg]} />
          <hemisphereLight args={[theme === "dark" ? "#9fb3ad" : "#ffffff", theme === "dark" ? "#1a1f1d" : "#c9cfcc", theme === "dark" ? 0.9 : 1.5]} />
          <directionalLight
            position={[cx + span * 0.6, span * 1.8, -cy + span * 0.9]}
            intensity={theme === "dark" ? 1.2 : 1.6}
            castShadow
            shadow-mapSize={[2048, 2048]}
            shadow-camera-left={-span}
            shadow-camera-right={span}
            shadow-camera-top={span}
            shadow-camera-bottom={-span}
            shadow-bias={-0.0004}
          />
          <Floor room={room} color={colors.floor} />
          <Walls room={room} colors={colors} doorsOpen={doorsOpen} />
          <ContactShadows position={[cx, 0.002, -cy]} scale={span * 1.6} opacity={theme === "dark" ? 0.6 : 0.35} blur={2.4} far={2} />
          {room.items.map((it) => (
            <ItemObject
              key={it.id}
              item={it}
              selected={it.id === selectedId}
              onSelect={onSelect}
              colors={colors}
              level={itemLevels?.[it.id]}
              flatHead={headless.has(it.id)}
            />
          ))}
          {candidates?.map((c, i) => <Ghost key={i} candidate={c} color={colors.accent} />)}
          <OrbitControls
            makeDefault
            target={target}
            enableDamping
            dampingFactor={0.08}
            minDistance={1.2}
            maxDistance={span * 4}
            maxPolarAngle={Math.PI / 2.1}
          />
          {onHeadingChange && <CameraHeading onChange={onHeadingChange} />}
        </Canvas>
      </SceneBoundary>
    </div>
  );
}

const forward = new THREE.Vector3();
const screenUp = new THREE.Vector3();

/** Reports the camera's quarter-turn heading whenever it changes (checked every frame, reported only on change). */
function CameraHeading({ onChange }: { onChange: (quarterTurns: number) => void }) {
  const last = useRef<number | null>(null);
  useFrame(({ camera }) => {
    // "Away from the viewer" on the ground: the view direction plus the screen's up direction, both flattened. The
    // second keeps it defined when looking straight down, where the view direction has no horizontal part.
    camera.getWorldDirection(forward);
    screenUp.set(0, 1, 0).applyQuaternion(camera.quaternion);
    // three (x, h, −y) → plan (x, y).
    const turns = headingQuarterTurns([forward.x + screenUp.x, -(forward.z + screenUp.z)]);
    if (turns !== last.current) {
      last.current = turns;
      onChange(turns);
    }
  });
  return null;
}

function ViewMessage({ title, detail, children }: { title: string; detail: string; children?: ReactNode }) {
  return (
    <div className="grid max-w-sm justify-items-center gap-2 text-center">
      <Box className="size-6 text-muted-foreground" aria-hidden />
      <p className="text-base font-medium">{title}</p>
      <p className="text-sm text-muted-foreground">{detail}</p>
      {children}
    </div>
  );
}

/** The scene's error boundary: says the 3D view couldn't be shown, logs why, and Try again remounts it. */
class SceneBoundary extends Component<{ children: ReactNode; onShownChange?: (shown: boolean) => void }, { failed: boolean; attempt: number }> {
  state = { failed: false, attempt: 0 };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.error("3D view failed", error);
    this.props.onShownChange?.(false);
  }
  render() {
    if (!this.state.failed) return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
    return (
      <div className="grid size-full place-items-center bg-[var(--plan-bg)] p-6">
        <ViewMessage title="Couldn't show the 3D view." detail="The floor plan still works.">
          <Button
            size="sm"
            onClick={() => {
              this.setState((s) => ({ failed: false, attempt: s.attempt + 1 }));
              this.props.onShownChange?.(true);
            }}
          >
            Try again
          </Button>
        </ViewMessage>
      </div>
    );
  }
}

function Floor({ room, color }: { room: Room; color: string }) {
  const geometry = useMemo(() => {
    const outline = wallOutline(room.walls);
    if (outline.length < 3) return null;
    const shape = new THREE.Shape(outline.map((p) => new THREE.Vector2(p[0], p[1])));
    return new THREE.ShapeGeometry(shape);
  }, [room.walls]);
  if (!geometry) return null;
  // ShapeGeometry lies in XY; turning −90° about X maps (x, y, 0) → (x, 0, −y).
  return (
    <mesh geometry={geometry} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
      <meshStandardMaterial color={color} roughness={0.9} />
    </mesh>
  );
}

interface WallPiece {
  key: string;
  pos: [number, number, number];
  rotY: number;
  size: [number, number, number];
  glass?: boolean;
  mirror?: boolean;
}

interface WallGroupData {
  id: string;
  /** Wall midpoint and outward unit normal, floor coords. */
  mid: [number, number];
  out: [number, number];
  pieces: WallPiece[];
  /** Frame and open leaf of every door in this wall (`open`: a doorway with no leaf, frame only). */
  doors: (DoorParts & { id: string; open: boolean })[];
  /** Solid low band shown instead of the pieces while the wall is cut away. */
  curb: WallPiece;
}

function Walls({ room, colors, doorsOpen }: { room: Room; colors: (typeof PALETTE)["light"]; doorsOpen: boolean }) {
  const groups = useMemo(() => {
    const outline = wallOutline(room.walls);
    const result: WallGroupData[] = [];
    for (const w of room.walls) {
      if (w.open) continue;
      const out: WallPiece[] = [];
      const u = unit(sub(w.b, w.a));
      const n = interiorNormal(w, outline);
      const rotY = Math.atan2(u[1], u[0]);
      // Push the wall outward by half its thickness so the inner face sits on the measured line.
      const shift = vscale(n, -WALL_T / 2);
      const openings: { span: [number, number]; z0: number; z1: number }[] = [];
      const doors: WallGroupData["doors"] = [];
      for (const d of room.doors) {
        if (wallFor(d, room.walls)?.id !== w.id) continue;
        openings.push({ span: openingSpan(d, w), z0: d.base_z, z1: d.base_z + d.height });
        doors.push({ id: d.id, open: d.open === true, ...doorParts(d, w, outline, WALL_T) });
      }
      for (const win of room.windows) {
        if (wallFor(win, room.walls)?.id !== w.id) continue;
        const span = openingSpan(win, w);
        if (win.kind === "window") {
          openings.push({ span, z0: win.base_z, z1: win.base_z + win.height });
          const mid = add(add(w.a, vscale(u, (span[0] + span[1]) / 2)), shift);
          out.push({ key: `${win.id}-glass`, pos: to3(mid, win.base_z + win.height / 2), rotY, size: [span[1] - span[0], win.height, 0.02], glass: true });
        } else {
          // Mirrors don't cut the wall: a thin reflective panel on the room side.
          const mid = add(w.a, vscale(u, (span[0] + span[1]) / 2));
          out.push({ key: `${win.id}-mirror`, pos: to3(add(mid, vscale(n, 0.012)), win.base_z + win.height / 2), rotY, size: [span[1] - span[0], win.height, 0.015], mirror: true });
        }
      }
      const L = dist(w.a, w.b);
      const solid = (key: string, s0: number, s1: number, z0: number, z1: number): WallPiece => ({
        key,
        pos: to3(add(add(w.a, vscale(u, (s0 + s1) / 2)), shift), (z0 + z1) / 2),
        rotY,
        size: [s1 - s0, z1 - z0, WALL_T],
      });
      wallPieces(w, openings).forEach((pc, i) => out.push(solid(`${w.id}-${i}`, pc.s0, pc.s1, pc.z0, pc.z1)));
      // Run the body past convex corners so neighbouring walls meet without a notch.
      const [e0, e1] = wallEndExtensions(w, room.walls, outline, WALL_T);
      if (e0 > 1e-4) out.push(solid(`${w.id}-end-0`, -e0, 0, 0, w.height));
      if (e1 > 1e-4) out.push(solid(`${w.id}-end-1`, L, L + e1, 0, w.height));
      result.push({
        id: w.id,
        mid: [(w.a[0] + w.b[0]) / 2, (w.a[1] + w.b[1]) / 2],
        out: [-n[0], -n[1]],
        pieces: out,
        doors,
        curb: solid(`${w.id}-curb`, -e0, L + e1, 0, w.height * CURB),
      });
    }
    return result;
  }, [room.walls, room.doors, room.windows]);

  return (
    <group>
      {groups.map((g) => (
        <CutawayWall key={g.id} data={g} colors={colors} doorsOpen={doorsOpen} />
      ))}
    </group>
  );
}

/**
 * Dollhouse cutaway: a wall whose outside faces the camera drops to a low curb
 * so it never hides the room. The pieces scale down around y = 0 (the floor);
 * once they reach curb height they are swapped for one solid curb box. Scaled
 * pieces alone would leave the opening as a slot in the curb, with the header
 * above a door/window floating as a thin strip over it.
 */
function CutawayWall({ data, colors, doorsOpen }: { data: WallGroupData; colors: (typeof PALETTE)["light"]; doorsOpen: boolean }) {
  const ref = useRef<THREE.Group>(null);
  const doorsRef = useRef<THREE.Group>(null);
  const curbRef = useRef<THREE.Mesh>(null);
  useFrame(({ camera }, dt) => {
    const g = ref.current;
    if (!g) return;
    // three (x, y, z) → floor (x, −z)
    const vx = camera.position.x - data.mid[0];
    const vy = -camera.position.z - data.mid[1];
    const facing = vx * data.out[0] + vy * data.out[1] > 0;
    const target = facing ? CURB : 1;
    g.scale.y = THREE.MathUtils.damp(g.scale.y, target, 10, dt);
    const cut = g.scale.y < CURB + 0.01;
    g.visible = !cut;
    if (curbRef.current) curbRef.current.visible = cut;
    // Doors sink with the wall, then disappear so a cut-away wall leaves no door slivers on the floor.
    if (doorsRef.current) doorsRef.current.visible = g.scale.y > 0.3;
  });
  return (
    <>
      <mesh ref={curbRef} visible={false} position={data.curb.pos} rotation={[0, data.curb.rotY, 0]} castShadow receiveShadow>
        <boxGeometry args={data.curb.size} />
        <meshStandardMaterial color={colors.wall} roughness={0.95} />
      </mesh>
      <group ref={ref}>
        <group ref={doorsRef}>
          {data.doors.map((d) => (
            <DoorObject key={d.id} parts={d} colors={colors} open={doorsOpen} noLeaf={d.open} />
          ))}
        </group>
        {data.pieces.map((p) => (
          <mesh key={p.key} position={p.pos} rotation={[0, p.rotY, 0]} castShadow={!p.glass && !p.mirror} receiveShadow>
            <boxGeometry args={p.size} />
            {p.glass ? (
              <meshPhysicalMaterial color={colors.glass} transparent opacity={0.28} roughness={0.05} metalness={0} />
            ) : p.mirror ? (
              <meshStandardMaterial color={colors.mirror} metalness={0.3} roughness={0.12} />
            ) : (
              <meshStandardMaterial color={colors.wall} roughness={0.95} />
            )}
          </mesh>
        ))}
      </group>
    </>
  );
}

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/**
 * A door in its opening: frame (jambs, head, casings on both faces) and a leaf
 * that swings toward its swing side, animating between open (DOOR.openAngle) and
 * shut (no animation with reduced motion). Geometry comes from doorParts
 * (lib/roomGeometry.ts). No pointer handlers, so it never takes a click from the furniture.
 */
function DoorObject({ parts, colors, open, noLeaf }: { parts: DoorParts; colors: (typeof PALETTE)["light"]; open: boolean; noLeaf?: boolean }) {
  const { leaf } = parts;
  const leafRef = useRef<THREE.Group>(null);
  const phi = useRef(open ? DOOR.openAngle : 0);
  useFrame((_, dt) => {
    const target = open ? DOOR.openAngle : 0;
    phi.current = reducedMotion() ? target : THREE.MathUtils.damp(phi.current, target, 6, dt);
    if (leafRef.current) leafRef.current.rotation.y = leaf.closedAngle + leaf.openSign * phi.current;
  });
  const t = leaf.thickness;
  const zc = (leaf.depthSign * t) / 2; // three-local z of the slab's centre
  const panelW = leaf.width - 0.2;
  const panelH = (leaf.height - 0.36) / 2;
  const handleX = leaf.width - 0.07;
  const handleY = leaf.handleZ - leaf.z0;
  return (
    <group>
      {parts.frame.map((b) => (
        <mesh key={b.key} position={to3(b.center, (b.z0 + b.z1) / 2)} rotation={[0, b.angle, 0]} castShadow receiveShadow>
          <boxGeometry args={[b.length, b.z1 - b.z0, b.depth]} />
          <meshStandardMaterial color={colors.doorFrame} roughness={0.7} />
        </mesh>
      ))}
      {!noLeaf && (
      <group ref={leafRef} position={to3(leaf.pivot, leaf.z0)} rotation={[0, leaf.closedAngle + leaf.openSign * phi.current, 0]}>
        <mesh position={[leaf.width / 2, leaf.height / 2, zc]} castShadow receiveShadow>
          <boxGeometry args={[leaf.width, leaf.height, t]} />
          <meshStandardMaterial color={colors.doorLeaf} roughness={0.6} />
        </mesh>
        {[-1, 1].map((face) =>
          [0.12 + panelH / 2, 0.24 + panelH * 1.5].map((y, i) => (
            <mesh key={`${face}-${i}`} position={[leaf.width / 2, y, zc + face * (t / 2 + 0.002)]} receiveShadow>
              <boxGeometry args={[panelW, panelH, 0.004]} />
              <meshStandardMaterial color={colors.doorLeaf} roughness={0.75} />
            </mesh>
          )),
        )}
        {[-1, 1].map((face) => (
          <group key={face} position={[handleX, handleY, zc + face * (t / 2 + 0.03)]}>
            <mesh position={[-0.05, 0, 0]} castShadow>
              <boxGeometry args={[0.12, 0.018, 0.018]} />
              <meshStandardMaterial color={colors.handle} metalness={0.6} roughness={0.35} />
            </mesh>
            <mesh position={[0, 0, -face * 0.015]} rotation={[Math.PI / 2, 0, 0]}>
              <cylinderGeometry args={[0.009, 0.009, 0.03, 12]} />
              <meshStandardMaterial color={colors.handle} metalness={0.6} roughness={0.35} />
            </mesh>
          </group>
        ))}
      </group>
      )}
    </group>
  );
}

function ItemObject({
  item,
  selected,
  onSelect,
  colors,
  level,
  flatHead = false,
}: {
  item: Item;
  selected: boolean;
  onSelect?: (id: string | null) => void;
  colors: (typeof PALETTE)["light"];
  level?: "bad" | "warn";
  /** A bed with a separate headboard item behind it: hide the model's built-in headboard. */
  flatHead?: boolean;
}) {
  const url = modelUrl(item.type);
  const onClick = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    onSelect?.(item.id);
  };
  const tint = level === "bad" ? colors.bad : level === "warn" ? colors.warn : null;
  const fallback = <BoxModel item={item} color={colors.box} tint={tint} />;
  return (
    <group position={to3(item.center)} rotation={[0, item.angle, 0]} onClick={onClick}>
      {item.type === "headboard" ? (
        <HeadboardModel item={item} tint={tint} />
      ) : url ? (
        <ModelBoundary fallback={fallback}>
          <Suspense fallback={fallback}>
            <KenneyModel url={url} item={item} tint={tint} flatHead={flatHead} />
          </Suspense>
        </ModelBoundary>
      ) : (
        fallback
      )}
      {selected && <SelectionRing item={item} color={colors.accent} />}
      {item.check && (
        <mesh position={[0, item.size[2] + 0.18, 0]}>
          <sphereGeometry args={[0.06, 20, 20]} />
          <meshStandardMaterial color={colors.warn} emissive={colors.warn} emissiveIntensity={0.35} />
        </mesh>
      )}
    </group>
  );
}

/** Bounding boxes of the original (unscaled) models, computed once per file. */
const bboxCache = new WeakMap<THREE.Object3D, THREE.Box3>();

/**
 * Kenney `bedDouble.glb` has its headboard in the same mesh as the frame (one node, primitives split only by
 * material), so it can't be hidden by name. Measured from the file: the mattress top is at y 0.225 and the
 * headboard (wood, z −1.125…−1.025) is the only geometry above it, rising to 0.375. Flattening the vertices above
 * BED_MATTRESS_TOP down to it turns the headboard into a low end rail; the bounding box used for scaling is the
 * original one, so the bed keeps its proportions.
 */
const BED_MATTRESS_TOP = 0.225;

function flattenHeadboard(mesh: THREE.Mesh) {
  const pos = mesh.geometry.getAttribute("position");
  let above = false;
  for (let i = 0; i < pos.count; i++) if (pos.getY(i) > BED_MATTRESS_TOP + 0.005) above = true;
  if (!above) return;
  mesh.geometry = mesh.geometry.clone();
  const p = mesh.geometry.getAttribute("position");
  for (let i = 0; i < p.count; i++) if (p.getY(i) > BED_MATTRESS_TOP) p.setY(i, BED_MATTRESS_TOP);
  p.needsUpdate = true;
  mesh.geometry.computeVertexNormals();
  mesh.geometry.computeBoundingBox();
  mesh.geometry.computeBoundingSphere();
}

function KenneyModel({ url, item, tint, flatHead = false }: { url: string; item: Item; tint: string | null; flatHead?: boolean }) {
  const gltf = useGLTF(url);
  const { object, box } = useMemo(() => {
    let box = bboxCache.get(gltf.scene);
    if (!box) {
      box = new THREE.Box3().setFromObject(gltf.scene);
      bboxCache.set(gltf.scene, box);
    }
    const object = gltf.scene.clone(true);
    object.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        // Own materials per copy, so tinting one item doesn't tint every item of its type.
        mesh.material = Array.isArray(mesh.material) ? mesh.material.map((m) => m.clone()) : mesh.material.clone();
        // Only the frame's geometry reaches above the mattress (cover and pillows peak at y 0.09 / 0.14 in their own frames).
        if (flatHead) flattenHeadboard(mesh);
      }
    });
    return { object, box };
  }, [gltf.scene, flatHead]);
  useEffect(() => {
    object.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if (!(m instanceof THREE.MeshStandardMaterial)) continue;
        m.emissive.set(tint ?? "#000000");
        m.emissiveIntensity = tint ? TINT_INTENSITY : 0;
      }
    });
  }, [object, tint]);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const [w, d, h] = item.size;
  // Inner: centre the model on X/Z and stand it on y = 0.
  // Middle: scale model X→width, Y→height, Z→depth, then turn by MODEL_YAW so its back is our back.
  return (
    <group rotation={[0, MODEL_YAW, 0]} scale={[w / (size.x || 1), h / (size.y || 1), d / (size.z || 1)]}>
      <primitive object={object} position={[-center.x, -box.min.y, -center.z]} />
    </group>
  );
}

/** The Kenney kit's own wood colour (linear baseColorFactor from bedDouble.glb), and a warm upholstery that reads against white walls. */
const KENNEY_WOOD = new THREE.Color().setRGB(0.896, 0.602, 0.393, THREE.LinearSRGBColorSpace);
const KENNEY_FABRIC = new THREE.Color().setRGB(0.62, 0.5, 0.42, THREE.LinearSRGBColorSpace);
/** Deepest the upholstered front of a headboard gets; any extra depth is a closed wooden body behind it. */
const HEADBOARD_PANEL_DEPTH = 0.12;

/**
 * Procedural headboard (the Kenney kit has none), filling the item's [w, d, h] box with its back on three +Z (the
 * item's back, against the wall). Always reads as a headboard: a wooden frame on two short legs with a top rail and
 * an upholstered front in vertical channels (tufted strips). A deep headboard (e.g. a bookcase headboard) gets a
 * closed wooden body behind the panel instead of open shelves, so it never looks like a shelf.
 */
function HeadboardModel({ item, tint }: { item: Item; tint: string | null }) {
  const [w, d, h] = item.size;
  const parts: { key: string; pos: [number, number, number]; size: [number, number, number]; color: THREE.Color }[] = [];
  const leg = Math.min(0.15, h * 0.15);
  const panelD = Math.min(d, HEADBOARD_PANEL_DEPTH);
  const bodyD = d - panelD;
  const front = -d / 2; // three z of the item's front face (the back is +d/2, on the wall)
  if (bodyD > 0.005) {
    // Closed wooden body behind the panel (full width and height, no openings).
    parts.push({ key: "body", pos: [0, h / 2, d / 2 - bodyD / 2], size: [w, h, bodyD], color: KENNEY_WOOD });
  } else {
    for (const s of [-1, 1]) {
      parts.push({ key: `leg${s}`, pos: [s * (w / 2 - 0.04), leg / 2, d / 2 - Math.min(d, 0.05) / 2], size: [0.05, leg, Math.min(d, 0.05)], color: KENNEY_WOOD });
    }
  }
  const panelBottom = bodyD > 0.005 ? 0.02 : leg;
  const panelH = Math.max(0.05, h - panelBottom);
  const frameD = panelD * 0.45;
  const cushionD = panelD - frameD;
  // Wooden frame plate and a top rail that caps the cushions.
  parts.push({ key: "frame", pos: [0, panelBottom + panelH / 2, front + cushionD + frameD / 2], size: [w, panelH, frameD], color: KENNEY_WOOD });
  const rail = Math.min(0.04, panelH / 10);
  parts.push({ key: "rail", pos: [0, h - rail / 2, front + panelD / 2], size: [w, rail, panelD], color: KENNEY_WOOD });
  // Upholstered channels: vertical strips with small gaps, inset from the frame edges.
  const inset = Math.min(0.035, w / 10, panelH / 10);
  const innerW = w - 2 * inset;
  const innerH = panelH - rail - inset;
  const n = Math.max(3, Math.min(12, Math.round(innerW / 0.18)));
  const gap = Math.min(0.012, innerW / n / 6);
  const stripW = (innerW - gap * (n - 1)) / n;
  for (let i = 0; i < n; i++) {
    const x = -innerW / 2 + stripW / 2 + i * (stripW + gap);
    parts.push({ key: `ch${i}`, pos: [x, panelBottom + inset + innerH / 2, front + cushionD / 2], size: [stripW, innerH, cushionD], color: KENNEY_FABRIC });
  }
  return (
    <group>
      {parts.map((p) => (
        <mesh key={p.key} position={p.pos} castShadow receiveShadow>
          <boxGeometry args={p.size} />
          <meshStandardMaterial color={p.color} roughness={1} metalness={0} emissive={tint ?? "#000000"} emissiveIntensity={tint ? TINT_INTENSITY : 0} />
        </mesh>
      ))}
    </group>
  );
}

let boxTexture: THREE.Texture | null = null;
/** A faint woven texture so plain boxes read as objects, not holes. */
function getBoxTexture(): THREE.Texture | null {
  if (boxTexture || typeof document === "undefined") return boxTexture;
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 64, 64);
  for (let i = 0; i < 900; i++) {
    const v = 225 + Math.floor(Math.random() * 30);
    ctx.fillStyle = `rgb(${v},${v},${v})`;
    ctx.fillRect(Math.random() * 64, Math.random() * 64, 2, 2);
  }
  boxTexture = new THREE.CanvasTexture(c);
  boxTexture.wrapS = boxTexture.wrapT = THREE.RepeatWrapping;
  boxTexture.repeat.set(2, 2);
  return boxTexture;
}

/** Emissive strength for problem tints: visible, but the model's own shading still reads. */
const TINT_INTENSITY = 0.45;

function BoxModel({ item, color, tint = null }: { item: Item; color: string; tint?: string | null }) {
  const [w, d, h] = item.size;
  const map = getBoxTexture();
  // Box local Z is three's −y floor axis, so depth goes on Z.
  return (
    <mesh position={[0, h / 2, 0]} castShadow receiveShadow>
      <boxGeometry args={[w, h, d]} />
      <meshStandardMaterial
        color={color}
        map={map ?? undefined}
        roughness={0.85}
        emissive={tint ?? "#000000"}
        emissiveIntensity={tint ? TINT_INTENSITY : 0}
      />
    </mesh>
  );
}

function SelectionRing({ item, color }: { item: Item; color: string }) {
  // Corners in item-local floor coords → three local (x, y, −z).
  const local = itemCorners({ center: [0, 0], angle: 0, size: [item.size[0] + 0.08, item.size[1] + 0.08, item.size[2]] });
  const pts = [...local, local[0]!].map((p) => new THREE.Vector3(p[0], 0.01, -p[1]));
  return <Line points={pts} color={color} lineWidth={2.5} />;
}

/** A will-it-fit spot: translucent box at the candidate's size, with its back edge marked. */
function Ghost({ candidate, color }: { candidate: Candidate; color: string }) {
  const [w = 0, d = 0, h = 0.05] = candidate.size;
  const height = Math.max(h, 0.05);
  const back = useMemo(() => [new THREE.Vector3(-w / 2, 0.012, d / 2), new THREE.Vector3(w / 2, 0.012, d / 2)], [w, d]);
  const edges = useMemo(() => new THREE.EdgesGeometry(new THREE.BoxGeometry(w, height, d)), [w, height, d]);
  return (
    <group position={to3(candidate.center)} rotation={[0, candidate.angle, 0]}>
      <mesh position={[0, height / 2, 0]} renderOrder={2}>
        <boxGeometry args={[w, height, d]} />
        <meshStandardMaterial color={color} transparent opacity={candidate.active ? 0.42 : 0.2} depthWrite={false} />
      </mesh>
      <lineSegments position={[0, height / 2, 0]} geometry={edges}>
        <lineBasicMaterial color={color} transparent opacity={candidate.active ? 1 : 0.55} />
      </lineSegments>
      <Line points={back} color={color} lineWidth={3} />
    </group>
  );
}

class ModelBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

// Start fetching every model as soon as the 3D chunk loads.
for (const file of Object.values(MODEL_FILES)) useGLTF.preload(`${import.meta.env.BASE_URL}models/kenney/${file}`);
