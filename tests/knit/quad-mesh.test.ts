import { describe, expect, it } from 'vitest';
import { knitMesh, knitMeshObj, type KnitMesh } from '../../src/knit/quad-mesh';
import { placeShapeNeedles } from '../../src/knit/shape-needles';
import type { ShapeGeometry } from '../../src/knit/shape-types';
import { parseMeshFile } from '../../src/import/mesh';

// Synthetic layouts: courses of loops at the given positions across, one course per unit height.
function geometry(rows: number[][], turnEnd: boolean[] = []): ShapeGeometry {
  return {
    courses: rows.map((row, index) => ({
      id: `c${index}`,
      index,
      points: row.map((across) => ({
        across,
        uv: [across / 10, index / 10] as [number, number],
        position: [across, index, 0] as [number, number, number],
      })),
      loops: row.map((across, j) => ({
        id: `l${index}-${j}`,
        across,
        uv: [across / 10, index / 10] as [number, number],
        position: [across, index, 0] as [number, number, number],
      })),
      extent: [Math.min(...row) - 0.1, Math.max(...row) + 0.1],
      leftBoundary: true,
      rightBoundary: !turnEnd[index],
      turnStart: false,
      turnEnd: !!turnEnd[index],
      length: row.length,
    })),
    contours: [],
    courseHeight: 1,
    stitchWidth: 1,
    contourRounding: [],
    courseRounding: [],
    maxLinkOffset: 0,
    resolution: 8,
    method: 'synthetic',
    issues: [],
  };
}
function meshOf(rows: number[][], turnEnd: boolean[] = []): KnitMesh {
  const g = geometry(rows, turnEnd);
  return knitMesh({ geometry: g, needles: placeShapeNeedles(g) });
}
const named = (m: KnitMesh, f: number) => m.faces[f].map((v) => m.ids[v]);
/** Signed area in the xy plane (all synthetic layouts are flat). */
function area(m: KnitMesh, face: number[]): number {
  let sum = 0;
  face.forEach((v, k) => {
    const [x0, y0] = m.positions[v],
      [x1, y1] = m.positions[face[(k + 1) % face.length]];
    sum += x0 * y1 - x1 * y0;
  });
  return sum / 2;
}

describe('knit-aligned mesh', () => {
  it('makes one quad per pair of loops in a regular layout', () => {
    const m = meshOf([
      [0, 1, 2],
      [0, 1, 2],
      [0, 1, 2],
    ]);
    expect(m.counts).toEqual({ quad: 4, triangle: 0, pentagon: 0, polygon: 0 });
    expect([m.openings, m.floats, m.isolated]).toEqual([0, 0, 0]);
    expect(named(m, 0)).toEqual(['l0-0', 'l0-1', 'l1-1', 'l1-0']);
    // Counter-clockwise faces with positive area cover the 2 × 2 sheet exactly.
    expect(m.faces.map((f) => area(m, f))).toEqual([1, 1, 1, 1]);
  });

  it('keeps a decrease as a triangle and an increase as a pentagon', () => {
    const decrease = meshOf([
      [0, 1, 2, 3, 4],
      [0, 1, 2, 3],
    ]);
    expect(decrease.counts).toEqual({ quad: 3, triangle: 1, pentagon: 0, polygon: 0 });
    const t = decrease.kinds.indexOf('triangle');
    expect(new Set(named(decrease, t))).toEqual(new Set(['l0-3', 'l0-4', 'l1-3']));
    const increase = meshOf([
      [0, 1, 2, 3],
      [0, 0.8, 1.6, 2.4, 3.2],
    ]);
    expect(increase.counts).toEqual({ quad: 2, triangle: 0, pentagon: 1, polygon: 0 });
    const p = increase.kinds.indexOf('pentagon');
    // The new loop has no parent, so it sits between two loops above one parent gap.
    expect(new Set(named(increase, p))).toEqual(new Set(['l0-2', 'l0-3', 'l1-2', 'l1-3', 'l1-4']));
  });

  it('closes short-row turns with pentagons and reports loops beyond the parents', () => {
    const short = meshOf(
      [
        [0, 1, 2, 3],
        [0, 1],
        [0, 1, 2, 3],
      ],
      [false, true, false]
    );
    expect(short.counts).toEqual({ quad: 3, triangle: 0, pentagon: 1, polygon: 0 });
    const p = short.kinds.indexOf('pentagon');
    expect(new Set(named(short, p))).toEqual(new Set(['l0-1', 'l0-2', 'l1-1', 'l2-1', 'l2-2']));
    expect(short.isolated).toBe(0);
    expect([...short.turns].filter(Boolean)).toHaveLength(1);
    const wide = meshOf([
      [0, 1, 2, 3],
      [0, 1, 2, 3, 4, 5, 6, 7],
    ]);
    // Edge increases have no parents: they belong to no face until a later course is knitted.
    expect(wide.counts.quad).toBe(3);
    expect(wide.isolated).toBe(4);
  });

  it('writes grouped OBJ faces that import again', () => {
    const m = meshOf([
      [0, 1, 2, 3, 4],
      [0, 1, 2, 3],
      [0, 0.8, 1.6, 2.4, 3.2],
    ]);
    const text = knitMeshObj(m, { application: 'test', title: 'synthetic' });
    expect(text).toContain('g quads\nf 1 2 7 6\n');
    expect(text).toMatch(/\ng triangles\nf /);
    expect(text).toMatch(/\ng pentagons\nf /);
    expect(text).toMatch(/\ng decrease-loops\np \d+/);
    expect(text).toMatch(/\ng increase-loops\np \d+/);
    const sourced = knitMeshObj(m, {
      application: 'test',
      title: 'synthetic',
      source: { name: 'part.obj', unit: 'mm', scaleToMeters: 0.001, centerMeters: [1, 0, 0] },
    });
    expect(sourced).toContain('\nv 1000 0 0\n');
    const { mesh } = parseMeshFile(new TextEncoder().encode(text).buffer as ArrayBuffer, {
      name: 'knit.obj',
      format: 'obj',
      unit: 'm',
    });
    const triangles = m.faces.reduce((sum, f) => sum + f.length - 2, 0);
    expect(mesh.positions.length / 3).toBe(m.positions.length);
    expect(mesh.indices.length / 3).toBe(triangles);
    expect(mesh.source.importLog?.map((e) => e.code)).toContain('obj-statements-ignored');
  });
});
