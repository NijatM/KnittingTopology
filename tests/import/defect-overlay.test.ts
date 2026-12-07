import { describe, expect, it } from 'vitest';
import { analyzeImportedMesh, parseMeshFile } from '../../src/import/mesh';
import {
  buildDefectOverlay,
  DEFECT_LAYERS,
  MAX_OVERLAY_ELEMENTS,
  type DefectLayer,
} from '../../src/import/defect-overlay';

// Synthetic: one square (2 triangles) whose boundary is 4 edges, plus a fin sharing edge 1–3.
const text = [
  'v 0 0 0',
  'v 1 0 0',
  'v 1 1 0',
  'v 0 1 0',
  'v 0.5 0.5 1',
  'f 1 2 3',
  'f 1 3 4',
  'f 1 3 5',
].join('\n');
const mesh = parseMeshFile(new TextEncoder().encode(text).buffer as ArrayBuffer, {
  name: 'fin.obj',
  format: 'obj',
  unit: 'm',
}).mesh;
const defects = analyzeImportedMesh(mesh).defects!;
const vertex = (v: number) => Array.from(mesh.positions.slice(v * 3, v * 3 + 3));

describe('defect overlay geometry', () => {
  it('draws exactly the selected layers at the stored centered coordinates', () => {
    expect(defects.nonManifoldEdges).toEqual(new Uint32Array([0, 2]));
    const overlay = buildDefectOverlay(mesh, defects, new Set<DefectLayer>(['nonManifoldEdges']));
    expect(overlay.points).toEqual([]);
    expect(overlay.segments).toEqual([
      { positions: [...vertex(0), ...vertex(2)], color: '#ff5c5c' },
    ]);
  });
  it('outlines each listed triangle with three segments', () => {
    const degenerate = {
      ...defects,
      degenerateTriangles: new Uint32Array([2]),
    };
    const overlay = buildDefectOverlay(mesh, degenerate, new Set(['degenerateTriangles'] as const));
    expect(overlay.segments[0].positions).toEqual([
      ...vertex(0),
      ...vertex(2),
      ...vertex(2),
      ...vertex(4),
      ...vertex(4),
      ...vertex(0),
    ]);
  });
  it('marks coincident pairs as points as well as zero-length segments', () => {
    const paired = {
      ...defects,
      nearCoincident: { ...defects.nearCoincident, pairCount: 1, pairs: new Uint32Array([1, 3]) },
    };
    const overlay = buildDefectOverlay(mesh, paired, new Set(['nearCoincident'] as const));
    expect(overlay.segments[0].positions).toEqual([...vertex(1), ...vertex(3)]);
    expect(overlay.points[0].positions).toEqual([...vertex(1), ...vertex(3)]);
  });
  it('caps every layer at the display limit', () => {
    const many = new Uint32Array((MAX_OVERLAY_ELEMENTS + 5) * 2);
    const overlay = buildDefectOverlay(
      mesh,
      { ...defects, boundaryEdges: many },
      new Set(['boundaryEdges'] as const)
    );
    expect(overlay.segments[0].positions.length).toBe(MAX_OVERLAY_ELEMENTS * 6);
    expect(
      DEFECT_LAYERS.find((l) => l.key === 'boundaryEdges')!.count({
        ...defects,
        boundaryEdges: many,
      })
    ).toBe(MAX_OVERLAY_ELEMENTS + 5);
  });
  it('lists every analysed defect family once', () => {
    expect(new Set(DEFECT_LAYERS.map((l) => l.key)).size).toBe(DEFECT_LAYERS.length);
    for (const layer of DEFECT_LAYERS) expect(layer.count(defects)).toBeGreaterThanOrEqual(0);
  });
});
