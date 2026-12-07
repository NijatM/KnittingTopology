import type { GenerationContext } from '../core/types';
import type { ImportLog } from './import-log';
import {
  checkpoint,
  compactVertices,
  decimal,
  decodeText,
  fail,
  MAX_RAW_TRIANGLES,
  MAX_RAW_VERTICES,
  textLines,
  triangulateFace,
  type TriangulationBudget,
} from './parse-common';

export const STL_NOTES = [
  'STL vertices are welded only when all three parsed coordinates are exactly equal; signed zero is canonicalized.',
  'Facet normals and binary attribute bytes are ignored; triangle orientation follows the vertex order.',
];

/** Exact-equality vertex identities through an open-addressing table over IEEE-754 bit patterns. */
class ExactWelder {
  readonly positions: number[] = [];
  readonly indices: number[] = [];
  private table = new Int32Array(1 << 12).fill(-1);
  private readonly bits = new Float64Array(1);
  private readonly words = new Uint32Array(this.bits.buffer);
  private hash(x: number, y: number, z: number): number {
    let h = 0x811c9dc5;
    for (const value of [x, y, z]) {
      this.bits[0] = value;
      h = Math.imul(h ^ this.words[0], 0x01000193);
      h = Math.imul(h ^ this.words[1], 0x01000193);
    }
    return (h ^ (h >>> 16)) >>> 0;
  }
  private grow(): void {
    const table = new Int32Array(this.table.length * 2).fill(-1),
      mask = table.length - 1,
      p = this.positions;
    for (let v = 0; v < p.length / 3; v++) {
      let slot = this.hash(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]) & mask;
      while (table[slot] >= 0) slot = (slot + 1) & mask;
      table[slot] = v;
    }
    this.table = table;
  }
  /** Returns the vertex index; coordinates must be finite. */
  vertex(x: number, y: number, z: number): number {
    x = x === 0 ? 0 : x;
    y = y === 0 ? 0 : y;
    z = z === 0 ? 0 : z;
    const p = this.positions,
      mask = this.table.length - 1;
    let slot = this.hash(x, y, z) & mask;
    for (let v = this.table[slot]; v >= 0; v = this.table[slot]) {
      if (p[v * 3] === x && p[v * 3 + 1] === y && p[v * 3 + 2] === z) return v;
      slot = (slot + 1) & mask;
    }
    const index = p.length / 3;
    if (index >= MAX_RAW_VERTICES) return fail('vertex limit exceeded');
    p.push(x, y, z);
    this.table[slot] = index;
    if ((index + 1) * 2 > this.table.length) this.grow();
    return index;
  }
  facet(
    points: number[],
    budget: TriangulationBudget,
    log: ImportLog,
    context?: GenerationContext
  ): void {
    const face: number[] = [];
    for (let i = 0; i < points.length; i += 3)
      face.push(this.vertex(points[i], points[i + 1], points[i + 2]));
    for (const v of triangulateFace(face, this.positions, budget, log, context))
      this.indices.push(v);
  }
}

function parseBinary(
  view: DataView,
  count: number,
  log: ImportLog,
  context?: GenerationContext
): { positions: number[]; indices: number[] } {
  const out = new ExactWelder(),
    budget = { work: 0 },
    points = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let triangle = 0; triangle < count; triangle++) {
    if (triangle % 256 === 0) checkpoint(context, (triangle / count) * 0.75);
    const offset = 84 + triangle * 50;
    for (let i = 0; i < 3; i++)
      if (!Number.isFinite(view.getFloat32(offset + i * 4, true))) {
        log.add('stl-invalid-normals-ignored');
        break;
      }
    for (let i = 0; i < 9; i++) points[i] = view.getFloat32(offset + 12 + i * 4, true);
    if (points.some((value) => !Number.isFinite(value))) log.add('facets-dropped-nonfinite');
    else out.facet(points, budget, log, context);
  }
  return out;
}

/**
 * ASCII facets are read line by line with case-insensitive keywords. A facet is kept when it has
 * at least three finite vertices; missing structural keywords are tolerated and counted.
 */
function parseAscii(
  data: ArrayBuffer,
  log: ImportLog,
  context?: GenerationContext
): { positions: number[]; indices: number[] } {
  const text = decodeText(data, log),
    out = new ExactWelder(),
    budget = { work: 0 };
  let solids = 0,
    endsolids = 0,
    facets = 0,
    first = true,
    open: { points: number[]; finite: boolean; outer: boolean; endloop: boolean } | null = null;
  const close = (endfacet: boolean) => {
    if (!open) return;
    if (!endfacet || !open.outer || !open.endloop) log.add('stl-structure-tolerated');
    if (!open.finite) log.add('facets-dropped-nonfinite');
    else if (open.points.length < 9) log.add('faces-dropped-too-few-vertices');
    else {
      if (++facets > MAX_RAW_TRIANGLES) return fail('triangle limit exceeded');
      out.facet(open.points, budget, log, context);
    }
    open = null;
  };
  for (const entry of textLines(text, log)) {
    if (entry.line % 256 === 1) checkpoint(context, (entry.offset / text.length) * 0.75);
    if (!entry.text) continue;
    const tokens = entry.text.split(/[ \t]+/),
      keyword = tokens[0].toLowerCase();
    if (first && keyword !== 'solid') log.add('stl-structure-tolerated');
    first = false;
    if (keyword === 'solid') {
      if (open) close(false);
      if (++solids > 1) log.add('stl-solids-merged');
    } else if (keyword === 'endsolid') {
      if (open) close(false);
      endsolids++;
    } else if (keyword === 'facet') {
      if (open) close(false);
      const normal = tokens.slice(2).map(decimal);
      if (
        tokens[1]?.toLowerCase() !== 'normal' ||
        normal.length !== 3 ||
        normal.some((v) => !Number.isFinite(v))
      )
        log.add('stl-invalid-normals-ignored');
      open = { points: [], finite: true, outer: false, endloop: false };
    } else if (keyword === 'outer' && open) open.outer = true;
    else if (keyword === 'endloop' && open) open.endloop = true;
    else if (keyword === 'vertex') {
      if (!open) {
        log.add('stl-structure-tolerated');
        open = { points: [], finite: true, outer: false, endloop: false };
      }
      const xyz = tokens.slice(1).map(decimal);
      if (xyz.length !== 3 || xyz.some((v) => !Number.isFinite(v))) open.finite = false;
      else open.points.push(...xyz);
    } else if (keyword === 'endfacet') {
      if (open) close(true);
      else log.add('stl-structure-tolerated');
    } else log.add('stl-lines-ignored');
  }
  close(false);
  if (endsolids < Math.max(1, solids)) log.add('stl-structure-tolerated');
  return out;
}

/** Welded vertices of facets that triangulated to nothing are not STL vertex identities. */
function usedOnly(mesh: { positions: number[]; indices: number[] }) {
  const used = new Uint8Array(mesh.positions.length / 3);
  for (const v of mesh.indices) used[v] = 1;
  if (used.every(Boolean)) return mesh;
  const invalid = used.map((u) => 1 - u),
    compact = compactVertices(mesh.positions, mesh.indices, invalid);
  return { positions: compact.positions, indices: compact.indices };
}

/**
 * Binary when the declared count matches the file length exactly (strict v1 rule). Otherwise
 * text beginning with "solid" is read as ASCII, and remaining files of at least one record are
 * read as binary with a counted count recovery.
 */
export function parseStl(
  data: ArrayBuffer,
  log: ImportLog,
  context?: GenerationContext
): { positions: number[]; indices: number[]; format: 'stl-ascii' | 'stl-binary'; notes: string[] } {
  const view = new DataView(data),
    declared = data.byteLength >= 84 ? view.getUint32(80, true) : 0,
    notes = [...STL_NOTES];
  const binary = (count: number) => {
    if (!count || count > MAX_RAW_TRIANGLES)
      return fail('invalid or excessive binary STL facet count');
    return {
      ...usedOnly(parseBinary(view, count, log, context)),
      format: 'stl-binary' as const,
      notes,
    };
  };
  if (data.byteLength >= 84 && data.byteLength === 84 + declared * 50) return binary(declared);
  const head = new TextDecoder('latin1')
    .decode(new Uint8Array(data, 0, Math.min(data.byteLength, 512)))
    .replace(/^\u00ef\u00bb\u00bf/, '')
    .trimStart()
    .toLowerCase();
  const textual =
    head.startsWith('solid') &&
    !new Uint8Array(data, 0, Math.min(data.byteLength, 4096)).includes(0);
  if (textual) return { ...usedOnly(parseAscii(data, log, context)), format: 'stl-ascii', notes };
  const available = Math.floor((data.byteLength - 84) / 50);
  if (data.byteLength < 134) return fail('file is neither a binary STL record set nor ASCII STL');
  if (declared > 0 && declared <= available) {
    log.add('stl-binary-trailing-bytes-ignored', data.byteLength - 84 - declared * 50);
    return binary(declared);
  }
  log.add('stl-binary-count-recovered');
  return binary(available);
}
