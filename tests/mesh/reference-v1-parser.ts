// Frozen copy of the strict v1 OBJ/STL parser (src/import/mesh.ts before tolerant import), kept
// only as a regression oracle: files it accepts must give identical meshes under the tolerant
// parser. It throws on everything outside the v1 subset. Do not import from application code.
import type { ImportedMeshData, MeshUnit, Vec3 } from '../../src/core/types';

const MAX_V = 200_000;
const MAX_T = 200_000;
const MAX_WORK = 5_000_000;
const SCALE: Record<MeshUnit, number> = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254 };
const MAX_POLYGON_VERTICES = 256;
const POLYGON_TOLERANCE = 1e-10;
const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const OBJ_NOTES = [
  'OBJ position indices are preserved; coincident declared vertices are not welded. Normals and materials are ignored; compatible per-position UVs are retained.',
  'Planar simple polygons use ear clipping; relative planarity/intersection tolerance 1e-10; maximum 256 sides.',
];
const UV_AVAILABLE_NOTE =
  'Complete single-valued OBJ texture coordinates were retained; rectangular chart suitability requires separate validation.';
const UV_UNAVAILABLE_NOTE =
  'A complete single-valued OBJ UV chart was unavailable: missing, invalid, unsupported or seamed texture coordinates remain inspection-only.';
const STL_NOTES = [
  'STL vertices are welded only when all three parsed coordinates are exactly equal; signed zero is canonicalized.',
  'Facet normals and binary attribute bytes are ignored; triangle orientation follows the vertex order.',
];
const HIGH_OFFSET_NOTE =
  'Large source offset relative to mesh extent limits positional precision in the parsed coordinates; centering cannot recover lost source precision.';
const IGNORED = ['vt', 'vn', 'o', 'g', 's', 'usemtl', 'mtllib'];

function fail(message: string): never {
  throw new Error(`v1: ${message}`);
}
function numberToken(token: string | undefined): number {
  if (token === undefined || !DECIMAL.test(token)) return fail('decimal');
  const value = Number(token);
  if (!Number.isFinite(value)) return fail('finite');
  return value === 0 ? 0 : value;
}
function bounds(positions: readonly number[]) {
  const min: Vec3 = [Infinity, Infinity, Infinity],
    max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const axis = i % 3;
    min[axis] = Math.min(min[axis], positions[i]);
    max[axis] = Math.max(max[axis], positions[i]);
  }
  const extent = max.map((value, axis) => value - min[axis]) as Vec3;
  return { min, max, extent, size: Math.max(...extent) };
}
function decodeText(data: ArrayBuffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return fail('utf-8');
  }
  if (text.includes('\0')) return fail('nul');
  return text;
}
function* textLines(text: string): Generator<{ text: string; offset: number; line: number }> {
  let offset = 0,
    line = 0;
  while (offset < text.length) {
    const end = text.indexOf('\n', offset),
      next = end < 0 ? text.length : end;
    if (next - offset > 65536) return fail('line');
    let content = text.slice(offset, next);
    if (end >= 0 && content.endsWith('\r')) content = content.slice(0, -1);
    if (/[\r\u0085\u2028\u2029]/.test(content) || /[^\S \t]/u.test(content)) return fail('ws');
    yield { text: content.replace(/^[ \t]+|[ \t]+$/g, ''), offset, line: ++line };
    offset = next + 1;
  }
}
type Point2 = [number, number];
function cross2(a: Point2, b: Point2, c: Point2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}
function triangulate(face: number[], positions: number[], budget: { work: number }): number[] {
  if (face.length === 3) return face;
  function spend(): void {
    if (++budget.work > MAX_WORK) return fail('work');
  }
  function orient(a: Point2, b: Point2, c: Point2): number {
    spend();
    return cross2(a, b, c);
  }
  if (new Set(face).size !== face.length) return fail('repeat');
  const points = face.map((index) => positions.slice(index * 3, index * 3 + 3) as Vec3);
  const box = bounds(points.flat());
  if (!(box.size > 0)) return fail('extent');
  const p = points.map((point) => point.map((v, axis) => (v - points[0][axis]) / box.size) as Vec3);
  const normal: Vec3 = [0, 0, 0];
  for (let i = 0; i < p.length; i++) {
    spend();
    const a = p[i],
      b = p[(i + 1) % p.length];
    normal[0] += (a[1] - b[1]) * (a[2] + b[2]);
    normal[1] += (a[2] - b[2]) * (a[0] + b[0]);
    normal[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  const norm = Math.hypot(...normal);
  if (norm <= POLYGON_TOLERANCE) return fail('area');
  const n = normal.map((value) => value / norm) as Vec3;
  if (
    p.some((point) => {
      spend();
      return Math.abs(point[0] * n[0] + point[1] * n[1] + point[2] * n[2]) > POLYGON_TOLERANCE;
    })
  )
    return fail('planar');
  const drop =
    Math.abs(n[0]) > Math.abs(n[1])
      ? Math.abs(n[0]) > Math.abs(n[2])
        ? 0
        : 2
      : Math.abs(n[1]) > Math.abs(n[2])
        ? 1
        : 2;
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
    spend();
    const a = q[i],
      b = q[(i + 1) % q.length];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= POLYGON_TOLERANCE) return fail('coincident');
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
        return fail('crossing');
    }
  }
  let signedArea = 0;
  for (let i = 0; i < q.length; i++) {
    spend();
    signedArea += q[i][0] * q[(i + 1) % q.length][1] - q[(i + 1) % q.length][0] * q[i][1];
  }
  const sign = Math.sign(signedArea),
    remaining = face.map((_, index) => index),
    result: number[] = [];
  while (remaining.length > 3) {
    let found = false;
    for (let i = 0; i < remaining.length; i++) {
      spend();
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
    if (!found) return fail('ears');
  }
  result.push(...remaining.map((i) => face[i]));
  return result;
}
function parseObj(text: string) {
  const positions: number[] = [],
    indices: number[] = [],
    ignored = new Set<string>(),
    budget = { work: 0 },
    texture: ([number, number] | null)[] = [],
    assignedUV = new Map<number, [number, number]>();
  let compatibleUV = true;
  for (const entry of textLines(text)) {
    const comment = entry.text.indexOf('#');
    const line = (comment >= 0 ? entry.text.slice(0, comment) : entry.text).replace(/[ \t]+$/g, '');
    if (!line) continue;
    const tokens = line.split(/[ \t]+/),
      command = tokens.shift()!;
    if (line.endsWith('\\')) return fail('continuation');
    if (command === 'v') {
      if (tokens.length !== 3 && tokens.length !== 4) return fail('v');
      if (tokens.length === 4 && numberToken(tokens[3]) !== 1) return fail('w');
      if (positions.length / 3 >= MAX_V) return fail('vertex limit');
      positions.push(...tokens.slice(0, 3).map(numberToken));
    } else if (command === 'vt') {
      if (texture.length >= MAX_V) return fail('vt limit');
      try {
        if (tokens.length < 1 || tokens.length > 3) throw new Error('vt');
        const values = tokens.map(numberToken);
        if (values.some((v) => Math.abs(v) > 1e9) || (values.length === 3 && values[2] !== 0))
          throw new Error('vt');
        texture.push([values[0]!, values[1] ?? 0]);
      } catch {
        texture.push(null);
      }
    } else if (command === 'f') {
      if (tokens.length < 3 || tokens.length > MAX_POLYGON_VERTICES) return fail('f size');
      if (indices.length / 3 + tokens.length - 2 > MAX_T) return fail('triangle limit');
      const face = tokens.map((token) => {
        const fields = token.split('/');
        if (
          fields.length > 3 ||
          !fields[0] ||
          fields.some((field, i) =>
            field
              ? !/^[+-]?\d+$/.test(field) ||
                Number(field) === 0 ||
                !Number.isSafeInteger(Number(field))
              : i !== 1 || fields.length !== 3
          )
        )
          return fail('f syntax');
        const index = Number(fields[0]);
        const resolved = index > 0 ? index - 1 : positions.length / 3 + index;
        if (resolved < 0 || resolved >= positions.length / 3) return fail('f range');
        const textureIndex = fields[1] ? Number(fields[1]) : 0;
        const resolvedTexture = textureIndex > 0 ? textureIndex - 1 : texture.length + textureIndex;
        const uv =
          textureIndex !== 0 && resolvedTexture >= 0 && resolvedTexture < texture.length
            ? texture[resolvedTexture]
            : null;
        if (!uv) compatibleUV = false;
        else {
          const previous = assignedUV.get(resolved);
          if (previous && (previous[0] !== uv[0] || previous[1] !== uv[1])) compatibleUV = false;
          else assignedUV.set(resolved, uv);
        }
        return resolved;
      });
      indices.push(...triangulate(face, positions, budget));
    } else if (IGNORED.includes(command)) ignored.add(command);
    else return fail('statement');
  }
  const uvs =
    compatibleUV && assignedUV.size === positions.length / 3 && texture.length > 0
      ? Array.from({ length: positions.length / 3 }, (_, i) => assignedUV.get(i)!).flat()
      : undefined;
  return {
    positions,
    indices,
    ...(uvs ? { uvs } : {}),
    notes: [
      ...OBJ_NOTES,
      uvs ? UV_AVAILABLE_NOTE : UV_UNAVAILABLE_NOTE,
      ...(ignored.size
        ? [`Ignored appearance/group statements: ${[...ignored].sort().join(', ')}.`]
        : []),
    ],
  };
}
function stlCollector() {
  const positions: number[] = [],
    indices: number[] = [],
    vertices = new Map<string, number>();
  return {
    positions,
    indices,
    add(point: number[]) {
      const p = point.map((value) => (value === 0 ? 0 : value));
      if (p.some((value) => !Number.isFinite(value))) return fail('stl finite');
      const key = p.join(','),
        existing = vertices.get(key);
      if (existing !== undefined) indices.push(existing);
      else {
        if (positions.length / 3 >= MAX_V) return fail('vertex limit');
        const index = positions.length / 3;
        vertices.set(key, index);
        positions.push(...p);
        indices.push(index);
      }
    },
  };
}
function parseStl(data: ArrayBuffer) {
  const view = new DataView(data),
    out = stlCollector();
  const count = data.byteLength >= 84 ? view.getUint32(80, true) : 0;
  const notes = [...STL_NOTES];
  if (data.byteLength >= 84 && data.byteLength === 84 + count * 50) {
    if (!count || count > MAX_T) return fail('count');
    for (let triangle = 0; triangle < count; triangle++) {
      const offset = 84 + triangle * 50;
      for (let i = 0; i < 3; i++)
        if (!Number.isFinite(view.getFloat32(offset + i * 4, true))) return fail('normal');
      for (let vertex = 0; vertex < 3; vertex++)
        out.add(
          [0, 1, 2].map((axis) => view.getFloat32(offset + 12 + vertex * 12 + axis * 4, true))
        );
    }
    return { positions: out.positions, indices: out.indices, format: 'stl-binary' as const, notes };
  }
  const text = decodeText(data),
    lines = textLines(text);
  function nextLine() {
    let next = lines.next();
    while (!next.done && !next.value.text) next = lines.next();
    return next;
  }
  let current = nextLine(),
    facets = 0;
  if (current.done || !/^solid(?:\s.*)?$/.test(current.value.text)) return fail('solid');
  current = nextLine();
  function expect(pattern: RegExp): RegExpMatchArray {
    const match = !current.done && current.value.text.match(pattern);
    if (!match) return fail('ascii');
    current = nextLine();
    return match;
  }
  while (!current.done && !/^endsolid(?:\s.*)?$/.test(current.value.text)) {
    if (++facets > MAX_T) return fail('triangle limit');
    const normal = expect(/^facet\s+normal\s+(\S+)\s+(\S+)\s+(\S+)$/);
    normal.slice(1).forEach(numberToken);
    expect(/^outer\s+loop$/);
    for (let vertex = 0; vertex < 3; vertex++) {
      const match = expect(/^vertex\s+(\S+)\s+(\S+)\s+(\S+)$/);
      out.add(match.slice(1).map(numberToken));
    }
    expect(/^endloop$/);
    expect(/^endfacet$/);
  }
  expect(/^endsolid(?:\s.*)?$/);
  if (!current.done || !facets) return fail('trailing');
  return { positions: out.positions, indices: out.indices, format: 'stl-ascii' as const, notes };
}
/** v1 parse without the final validation (callers compare against validated tolerant output). */
export function referenceParseV1(
  data: ArrayBuffer,
  options: { name: string; format: 'obj' | 'stl'; unit: MeshUnit }
): ImportedMeshData {
  const parsed =
    options.format === 'obj'
      ? { ...parseObj(decodeText(data)), format: 'obj' as const }
      : parseStl(data);
  const scale = SCALE[options.unit];
  for (let i = 0; i < parsed.positions.length; i++) parsed.positions[i] *= scale;
  const box = bounds(parsed.positions),
    center = box.min.map((v, axis) => v / 2 + box.max[axis] / 2) as Vec3;
  for (let i = 0; i < parsed.positions.length; i++) parsed.positions[i] -= center[i % 3];
  const centeredBox = bounds(parsed.positions),
    correction = centeredBox.min.map((v, axis) => v / 2 + centeredBox.max[axis] / 2) as Vec3;
  for (let i = 0; i < parsed.positions.length; i++) parsed.positions[i] -= correction[i % 3];
  for (let axis = 0; axis < 3; axis++) center[axis] += correction[axis];
  if (Math.max(...center.map(Math.abs)) / box.size > 1e7) parsed.notes.push(HIGH_OFFSET_NOTE);
  return {
    positions: parsed.positions,
    indices: parsed.indices,
    ...('uvs' in parsed && parsed.uvs ? { uvs: parsed.uvs } : {}),
    source: {
      name: options.name,
      format: parsed.format,
      unit: options.unit,
      scaleToMeters: scale,
      centerMeters: center,
      indexing: parsed.format === 'obj' ? 'obj-indices' : 'stl-exact-weld',
      notes: parsed.notes,
    },
  };
}
