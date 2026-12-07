// Knit-aligned polygon mesh (D14, D31): one vertex per knitted loop, faces bounded by course and wale
// links. Quads where the fabric is regular; increases, decreases and short-row turns give triangles,
// pentagons or other polygons, which are kept and flagged rather than forced into quads.
import type { Vec3 } from '../core/types';
import type { ShapeResult, ShapeRole } from './shape-types';

export const KNIT_MESH_METHOD = 'knit-loop-faces/v1';
/** Traced faces with more vertices than this are openings in the fabric and stay open. */
export const MAX_KNIT_FACE_VERTICES = 8;
export type KnitFaceKind = 'quad' | 'triangle' | 'pentagon' | 'polygon';
export const KNIT_FACE_KINDS: readonly KnitFaceKind[] = ['quad', 'triangle', 'pentagon', 'polygon'];

export interface KnitMesh {
  /** One position per loop, in the surface frame (meters). */
  positions: Vec3[];
  ids: string[];
  roles: ShapeRole[];
  /** Loops at a short-row turn (first or last loop of a course that turns). */
  turns: Uint8Array;
  /** Vertex ids, counter-clockwise in needle (x) × course (y) order. */
  faces: number[][];
  kinds: KnitFaceKind[];
  counts: Record<KnitFaceKind, number>;
  /** Traced faces left open: more than `MAX_KNIT_FACE_VERTICES` vertices or a repeated vertex. */
  openings: number;
  /** Neighbouring loops of one course more than one needle apart (a float), not joined. */
  floats: number;
  /** Loops that belong to no face. */
  isolated: number;
}

/**
 * Faces of the knit graph drawn in the needle × course plane: course links join neighbouring loops
 * of a course (adjacent needles), wale links join each loop to its parents. Every bounded face of
 * this plane graph becomes a mesh face. Assumes the drawing is planar (no crossing wales), which the
 * knit graph checks report.
 */
export function knitMesh(shape: Pick<ShapeResult, 'needles' | 'geometry'>): KnitMesh {
  const placements = shape.needles.placements,
    n = placements.length,
    index = new Map(placements.map((p, i) => [p.loop.id, i])),
    x = placements.map((p) => p.needle),
    y = placements.map((p) => p.course),
    neighbours: number[][] = Array.from({ length: n }, () => []),
    seen = new Set<number>();
  const link = (a: number, b: number) => {
    if (a === b) return;
    const key = Math.min(a, b) * n + Math.max(a, b);
    if (seen.has(key)) return;
    seen.add(key);
    neighbours[a].push(b);
    neighbours[b].push(a);
  };
  let floats = 0;
  const courses = new Map<number, number[]>();
  placements.forEach((p, i) => {
    const list = courses.get(p.course);
    if (list) list.push(i);
    else courses.set(p.course, [i]);
    for (const id of p.parents) {
      const parent = index.get(id);
      if (parent !== undefined) link(i, parent);
    }
  });
  for (const list of courses.values()) {
    list.sort((a, b) => x[a] - x[b]);
    for (let k = 1; k < list.length; k++)
      if (x[list[k]] - x[list[k - 1]] === 1) link(list[k - 1], list[k]);
      else floats++;
  }
  // Counter-clockwise neighbour order; the face left of u→v continues with v→w, where w comes just
  // before u around v.
  const angle = (from: number, to: number) => Math.atan2(y[to] - y[from], x[to] - x[from]);
  neighbours.forEach((list, v) => list.sort((a, b) => angle(v, a) - angle(v, b) || a - b));
  const used = neighbours.map((list) => new Uint8Array(list.length)),
    faces: number[][] = [],
    kinds: KnitFaceKind[] = [],
    counts: Record<KnitFaceKind, number> = { quad: 0, triangle: 0, pentagon: 0, polygon: 0 },
    inFace = new Uint8Array(n);
  let openings = 0;
  for (let start = 0; start < n; start++)
    for (let s = 0; s < neighbours[start].length; s++) {
      if (used[start][s]) continue;
      const face: number[] = [];
      let u = start,
        slot = s,
        area = 0,
        bounded = true;
      while (!used[u][slot]) {
        used[u][slot] = 1;
        const v = neighbours[u][slot];
        face.push(u);
        area += x[u] * y[v] - x[v] * y[u];
        if (face.length > 4 * MAX_KNIT_FACE_VERTICES) bounded = false;
        const around = neighbours[v],
          back = around.indexOf(u);
        slot = (back - 1 + around.length) % around.length;
        u = v;
      }
      if (!(area > 0)) continue; // the outer face of each piece
      if (!bounded || face.length > MAX_KNIT_FACE_VERTICES || new Set(face).size !== face.length) {
        openings++;
        continue;
      }
      const kind: KnitFaceKind =
        face.length === 4
          ? 'quad'
          : face.length === 3
            ? 'triangle'
            : face.length === 5
              ? 'pentagon'
              : 'polygon';
      faces.push(face);
      kinds.push(kind);
      counts[kind]++;
      for (const v of face) inFace[v] = 1;
    }
  const turns = new Uint8Array(n);
  for (const course of shape.geometry.courses) {
    const first = course.loops[0] && index.get(course.loops[0].id),
      last = course.loops.length ? index.get(course.loops.at(-1)!.id) : undefined;
    if (course.turnStart && first !== undefined) turns[first] = 1;
    if (course.turnEnd && last !== undefined) turns[last] = 1;
  }
  return {
    positions: placements.map((p) => [...p.loop.position] as Vec3),
    ids: placements.map((p) => p.loop.id),
    roles: placements.map((p) => p.role),
    turns,
    faces,
    kinds,
    counts,
    openings,
    floats,
    isolated: n - inFace.reduce((sum, v) => sum + v, 0),
  };
}

const GROUP: Record<KnitFaceKind, string> = {
  quad: 'quads',
  triangle: 'triangles',
  pentagon: 'pentagons',
  polygon: 'polygons',
};
const POINT_GROUPS: [string, (mesh: KnitMesh, v: number) => boolean][] = [
  ['increase-loops', (m, v) => m.roles[v] === 'increase' || m.roles[v] === 'edge increase'],
  ['decrease-loops', (m, v) => m.roles[v] === 'decrease'],
  ['short-row-turn-loops', (m, v) => m.turns[v] === 1],
];

export interface KnitMeshExportInfo {
  application: string;
  title: string;
  /** Imported surfaces: coordinates are written in the source unit and placement. */
  source?: { name: string; unit: string; scaleToMeters: number; centerMeters: Vec3 };
}
const ascii = (line: string) => line.replace(/[^\x20-\x7e]/g, '?');
const decimal = (value: number) => `${Number(value.toPrecision(15))}`;

/** Wavefront OBJ: faces grouped by kind, loops of increases, decreases and turns as point groups. */
export function knitMeshObj(mesh: KnitMesh, info: KnitMeshExportInfo): string {
  const s = info.source,
    c = mesh.counts,
    lines = [
      `Knitting Topology knit-aligned mesh (${info.application})`,
      `Knit layout: ${info.title}`,
      `Method: ${KNIT_MESH_METHOD}; one vertex per knitted loop; faces bounded by course and wale links, counter-clockwise in needle x course order`,
      `Faces: ${c.quad} quads, ${c.triangle} triangles, ${c.pentagon} pentagons, ${c.polygon} other polygons; ${mesh.openings} openings left open; ${mesh.floats} floats not joined; ${mesh.isolated} loops in no face`,
      'Triangles, pentagons and other polygons occur at increases, decreases and short-row turns; they are kept and grouped, not forced into quads.',
      s
        ? `Source: ${s.name}; units: ${s.unit}; coordinates restored to the source placement`
        : 'Units: meters',
      'Design-level geometry: loop positions on the surface, not a simulation of the knitted fabric.',
    ].map((line) => `# ${ascii(line)}`);
  for (const p of mesh.positions) {
    const q = s ? p.map((v, k) => (v + s.centerMeters[k]) / s.scaleToMeters) : p;
    lines.push(`v ${q.map(decimal).join(' ')}`);
  }
  for (const kind of KNIT_FACE_KINDS) {
    if (!mesh.counts[kind]) continue;
    lines.push(`g ${GROUP[kind]}`);
    mesh.faces.forEach((face, f) => {
      if (mesh.kinds[f] === kind) lines.push(`f ${face.map((v) => v + 1).join(' ')}`);
    });
  }
  for (const [group, test] of POINT_GROUPS) {
    const ids: number[] = [];
    for (let v = 0; v < mesh.positions.length; v++) if (test(mesh, v)) ids.push(v + 1);
    if (ids.length) lines.push(`g ${group}`, `p ${ids.join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
}
