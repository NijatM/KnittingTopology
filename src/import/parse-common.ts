import type { GenerationContext, Vec3 } from '../core/types';
import type { ImportLog } from './import-log';

/** Session limits for a raw source file; stored meshes have the smaller working limits. */
export const MAX_IMPORT_BYTES = 256 * 1024 * 1024;
export const MAX_RAW_VERTICES = 2_000_000;
export const MAX_RAW_TRIANGLES = 2_000_000;
/** Cumulative polygon geometric-predicate and loop work, independent of wall time. */
export const MAX_TRIANGULATION_WORK = 200_000_000;
export const MAX_POLYGON_VERTICES = 256;
const POLYGON_TOLERANCE = 1e-10;
const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

export function fail(message: string): never {
  throw new Error(`Mesh import: ${message}`);
}
export function checkpoint(
  context?: GenerationContext,
  fraction?: number,
  stage = 'Reading mesh'
): void {
  if (context?.cancelled?.()) {
    const error = new Error('Mesh import cancelled');
    error.name = 'AbortError';
    throw error;
  }
  if (fraction !== undefined) context?.progress?.(fraction, stage);
}
/** Finite decimal value of a token, or NaN; signed zero is canonicalized. */
export function decimal(token: string | undefined): number {
  if (token === undefined || !DECIMAL.test(token)) return NaN;
  const value = Number(token);
  return value === 0 ? 0 : Number.isFinite(value) ? value : NaN;
}

/** Strict UTF-8 first; otherwise replacement decoding, counted in the import log. */
export function decodeText(data: ArrayBuffer, log: ImportLog): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    text = new TextDecoder('utf-8').decode(data);
    let replaced = 0;
    for (let i = text.indexOf('\ufffd'); i >= 0; i = text.indexOf('\ufffd', i + 1)) replaced++;
    log.add('invalid-utf8-replaced', Math.max(1, replaced));
  }
  if (text.includes('\0')) return fail('text file contains NUL bytes');
  return text;
}

const UNICODE_BREAK = /[\u0085\u2028\u2029]/;
const OTHER_WHITESPACE = /[^\S \t]/gu;
/**
 * Bounded lines without expanding the file into tokens. LF and CRLF are the strict breaks.
 * CR-only, NEL, LS and PS breaks and other Unicode whitespace (read as spaces) are accepted and
 * counted per resulting line.
 */
export function* textLines(
  text: string,
  log: ImportLog
): Generator<{ text: string; offset: number; line: number }> {
  let offset = 0,
    line = 0,
    nextLF = text.indexOf('\n'),
    nextCR = text.indexOf('\r');
  while (offset < text.length) {
    if (nextLF >= 0 && nextLF < offset) nextLF = text.indexOf('\n', offset);
    if (nextCR >= 0 && nextCR < offset) nextCR = text.indexOf('\r', offset);
    const lf = nextLF < 0 ? text.length : nextLF,
      cr = nextCR < 0 ? text.length : nextCR;
    let end = lf,
      step = 1,
      normalized = false;
    if (cr < lf) {
      end = cr;
      if (cr + 1 === nextLF) step = 2;
      else normalized = true;
    }
    if (end - offset > 65536) return fail('text lines may contain at most 65536 characters');
    const content = text.slice(offset, end),
      parts = UNICODE_BREAK.test(content) ? content.split(UNICODE_BREAK) : [content];
    for (let i = 0; i < parts.length; i++) {
      let part = parts[i],
        changed = i < parts.length - 1 || normalized;
      OTHER_WHITESPACE.lastIndex = 0;
      if (OTHER_WHITESPACE.test(part)) {
        part = part.replace(OTHER_WHITESPACE, ' ');
        changed = true;
      }
      if (changed) log.add('text-separators-normalized');
      yield { text: part.replace(/^[ \t]+|[ \t]+$/g, ''), offset, line: ++line };
    }
    offset = end + step;
  }
}

class PolygonError extends Error {}
type Point2 = [number, number];
function cross2(a: Point2, b: Point2, c: Point2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}
export interface TriangulationBudget {
  work: number;
}
function spend(budget: TriangulationBudget, amount = 1): void {
  if ((budget.work += amount) > MAX_TRIANGULATION_WORK)
    return fail(
      `cumulative polygon triangulation work exceeds ${MAX_TRIANGULATION_WORK} operations`
    );
}
/** Translate to the first vertex and scale by the polygon extent; returns null without extent. */
function normalizedPoints(face: number[], positions: ArrayLike<number>): Vec3[] | null {
  const points = face.map((index) => [
    positions[index * 3],
    positions[index * 3 + 1],
    positions[index * 3 + 2],
  ]);
  let size = 0;
  for (let axis = 0; axis < 3; axis++) {
    const values = points.map((point) => point[axis]);
    size = Math.max(size, Math.max(...values) - Math.min(...values));
  }
  if (!(size > 0)) return null;
  return points.map((point) => point.map((v, axis) => (v - points[0][axis]) / size) as Vec3);
}
function newellNormal(p: Vec3[], budget: TriangulationBudget): Vec3 {
  const normal: Vec3 = [0, 0, 0];
  for (let i = 0; i < p.length; i++) {
    spend(budget);
    const a = p[i],
      b = p[(i + 1) % p.length];
    normal[0] += (a[1] - b[1]) * (a[2] + b[2]);
    normal[1] += (a[2] - b[2]) * (a[0] + b[0]);
    normal[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return normal;
}
function dominantAxis(n: Vec3): number {
  const x = Math.abs(n[0]),
    y = Math.abs(n[1]),
    z = Math.abs(n[2]);
  return x > y ? (x > z ? 0 : 2) : y > z ? 1 : 2;
}

/** Strict v1 subset: planar simple polygons by ear clipping at relative tolerance 1e-10. */
function strictTriangulate(
  face: number[],
  positions: ArrayLike<number>,
  budget: TriangulationBudget,
  context?: GenerationContext
): number[] {
  const reject = (message: string): never => {
    throw new PolygonError(message);
  };
  function orient(a: Point2, b: Point2, c: Point2): number {
    spend(budget);
    return cross2(a, b, c);
  }
  if (new Set(face).size !== face.length) reject('polygon repeats a vertex');
  const p = normalizedPoints(face, positions) ?? reject('polygon has no extent');
  const normal = newellNormal(p, budget),
    norm = Math.hypot(...normal);
  if (norm <= POLYGON_TOLERANCE) reject('polygon is self-crossing or has zero projected area');
  const n = normal.map((value) => value / norm) as Vec3;
  if (
    p.some((point) => {
      spend(budget);
      return Math.abs(point[0] * n[0] + point[1] * n[1] + point[2] * n[2]) > POLYGON_TOLERANCE;
    })
  )
    reject('nonplanar polygon');
  const drop = dominantAxis(n);
  const q = p.map((point) => point.filter((_, axis) => axis !== drop) as Point2);
  function onSegment(a: Point2, b: Point2, c: Point2): boolean {
    return (
      Math.abs(orient(a, b, c)) <= POLYGON_TOLERANCE &&
      c[0] >= Math.min(a[0], b[0]) - POLYGON_TOLERANCE &&
      c[0] <= Math.max(a[0], b[0]) + POLYGON_TOLERANCE &&
      c[1] >= Math.min(a[1], b[1]) - POLYGON_TOLERANCE &&
      c[1] <= Math.max(a[1], b[1]) + POLYGON_TOLERANCE
    );
  }
  for (let i = 0; i < q.length; i++) {
    spend(budget);
    const a = q[i],
      b = q[(i + 1) % q.length];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= POLYGON_TOLERANCE)
      reject('coincident adjacent vertices');
    for (let j = i + 1; j < q.length; j++) {
      if (j === i + 1 || (i === 0 && j === q.length - 1)) continue;
      const c = q[j],
        d = q[(j + 1) % q.length];
      const abC = orient(a, b, c),
        abD = orient(a, b, d),
        cdA = orient(c, d, a),
        cdB = orient(c, d, b);
      if (
        (abC * abD < 0 && cdA * cdB < 0) ||
        onSegment(a, b, c) ||
        onSegment(a, b, d) ||
        onSegment(c, d, a) ||
        onSegment(c, d, b)
      )
        reject('self-crossing or touching polygon boundary');
    }
  }
  let signedArea = 0;
  for (let i = 0; i < q.length; i++) {
    spend(budget);
    signedArea += q[i][0] * q[(i + 1) % q.length][1] - q[(i + 1) % q.length][0] * q[i][1];
  }
  const sign = Math.sign(signedArea),
    remaining = face.map((_, index) => index),
    result: number[] = [];
  while (remaining.length > 3) {
    checkpoint(context);
    let found = false;
    for (let i = 0; i < remaining.length; i++) {
      spend(budget);
      const prev = remaining[(i + remaining.length - 1) % remaining.length],
        at = remaining[i],
        next = remaining[(i + 1) % remaining.length];
      if (sign * orient(q[prev], q[at], q[next]) <= POLYGON_TOLERANCE) continue;
      const contains = remaining.some(
        (k) =>
          k !== prev &&
          k !== at &&
          k !== next &&
          sign * orient(q[prev], q[at], q[k]) >= -POLYGON_TOLERANCE &&
          sign * orient(q[at], q[next], q[k]) >= -POLYGON_TOLERANCE &&
          sign * orient(q[next], q[prev], q[k]) >= -POLYGON_TOLERANCE
      );
      if (contains) continue;
      result.push(face[prev], face[at], face[next]);
      remaining.splice(i, 1);
      found = true;
      break;
    }
    if (!found) reject('polygon cannot be triangulated unambiguously');
  }
  result.push(...remaining.map((i) => face[i]));
  return result;
}

/**
 * Fallback for polygons outside the strict subset: ear clipping in the Newell-normal projection
 * without planarity or simplicity requirements. When no empty convex ear exists, the most convex
 * corner is clipped. Polygons above 256 sides, or without a projected normal, use a fan from the
 * first vertex. Always n − 2 triangles in the polygon's winding; overlaps are possible and the
 * caller counts every use in the import log.
 */
function fallbackTriangulate(
  face: number[],
  positions: ArrayLike<number>,
  budget: TriangulationBudget,
  context?: GenerationContext
): number[] {
  const fan = (): number[] => {
    spend(budget, face.length);
    const result: number[] = [];
    for (let i = 1; i + 1 < face.length; i++) result.push(face[0], face[i], face[i + 1]);
    return result;
  };
  const p = face.length <= MAX_POLYGON_VERTICES ? normalizedPoints(face, positions) : null;
  if (!p) return fan();
  const normal = newellNormal(p, budget);
  if (!(Math.hypot(...normal) > 0)) return fan();
  const drop = dominantAxis(normal),
    sign = Math.sign(normal[drop]) * (drop === 1 ? -1 : 1);
  const q = p.map((point) => point.filter((_, axis) => axis !== drop) as Point2);
  const remaining = face.map((_, index) => index),
    result: number[] = [];
  while (remaining.length > 3) {
    checkpoint(context);
    let ear = -1,
      best = 0,
      bestTurn = -Infinity;
    for (let i = 0; i < remaining.length && ear < 0; i++) {
      const prev = remaining[(i + remaining.length - 1) % remaining.length],
        at = remaining[i],
        next = remaining[(i + 1) % remaining.length];
      spend(budget);
      const turn = sign * cross2(q[prev], q[at], q[next]);
      if (turn > bestTurn) {
        bestTurn = turn;
        best = i;
      }
      if (!(turn > 0)) continue;
      spend(budget, remaining.length);
      const blocked = remaining.some(
        (k) =>
          k !== prev &&
          k !== at &&
          k !== next &&
          sign * cross2(q[prev], q[at], q[k]) >= 0 &&
          sign * cross2(q[at], q[next], q[k]) >= 0 &&
          sign * cross2(q[next], q[prev], q[k]) >= 0
      );
      if (!blocked) ear = i;
    }
    const i = ear >= 0 ? ear : best;
    result.push(
      face[remaining[(i + remaining.length - 1) % remaining.length]],
      face[remaining[i]],
      face[remaining[(i + 1) % remaining.length]]
    );
    remaining.splice(i, 1);
  }
  result.push(...remaining.map((i) => face[i]));
  return result;
}

/**
 * Triangles are kept verbatim (including repeated-index triangles). Larger polygons collapse
 * consecutive repeated indices, try the strict subset, then the counted fallback.
 */
export function triangulateFace(
  face: number[],
  positions: ArrayLike<number>,
  budget: TriangulationBudget,
  log: ImportLog,
  context?: GenerationContext
): number[] {
  if (face.length === 3) return face;
  const polygon: number[] = [];
  for (const v of face) if (polygon.at(-1) !== v) polygon.push(v);
  while (polygon.length > 1 && polygon.at(-1) === polygon[0]) polygon.pop();
  if (polygon.length !== face.length) log.add('faces-repeated-vertices-collapsed');
  if (polygon.length < 3) {
    log.add('faces-dropped-too-few-vertices');
    return [];
  }
  if (polygon.length === 3) return polygon;
  if (polygon.length <= MAX_POLYGON_VERTICES)
    try {
      return strictTriangulate(polygon, positions, budget, context);
    } catch (error) {
      if (!(error instanceof PolygonError)) throw error;
    }
  log.add('polygons-fallback-triangulated');
  return fallbackTriangulate(polygon, positions, budget, context);
}

/**
 * Drop declared vertices marked invalid (non-finite) and renumber the remaining ones in order.
 * Callers must already have dropped faces that reference invalid vertices.
 */
export function compactVertices(
  positions: number[],
  indices: number[],
  invalid: Uint8Array,
  uvs?: number[]
): { positions: number[]; indices: number[]; uvs?: number[]; dropped: number } {
  const map = new Int32Array(invalid.length),
    kept: number[] = [],
    keptUV: number[] = [];
  let next = 0;
  for (let v = 0; v < invalid.length; v++) {
    if (invalid[v]) {
      map[v] = -1;
      continue;
    }
    map[v] = next++;
    kept.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
    if (uvs) keptUV.push(uvs[v * 2], uvs[v * 2 + 1]);
  }
  return {
    positions: kept,
    indices: indices.map((v) => map[v]),
    ...(uvs ? { uvs: keptUV } : {}),
    dropped: invalid.length - next,
  };
}
