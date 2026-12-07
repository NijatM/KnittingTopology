import { describe, expect, it } from 'vitest';
import type { ImportedMeshData, MeshStage } from '../../src/core/types';
import { analyzeImportedMesh, parseMeshFile, validateImportedMesh } from '../../src/import/mesh';
import {
  MESH_STAGE_DEFINITIONS,
  MESH_STAGE_ORDER,
  newStage,
  RECOMMENDED_REPAIRS,
  runStageChain,
  validateStage,
  withStage,
} from '../../src/mesh/stages';

// Synthetic broken OBJ (millimetres, placed at x = 300): two 4 × 4 grid halves with
// duplicated seam vertices, three flipped triangles, one repeated triangle and a far speck.
function brokenObj(): string {
  const lines: string[] = [],
    faces: number[][] = [];
  const half = (x0: number) => {
    const base = lines.length;
    for (let j = 0; j <= 4; j++)
      for (let i = 0; i <= 4; i++) lines.push(`v ${300 + x0 + i * 10} ${j * 10} 0`);
    for (let j = 0; j < 4; j++)
      for (let i = 0; i < 4; i++) {
        const a = base + j * 5 + i + 1;
        faces.push([a, a + 1, a + 6], [a, a + 6, a + 5]);
      }
  };
  half(0);
  half(40);
  for (const t of [3, 17, 40]) faces[t] = [faces[t][0], faces[t][2], faces[t][1]];
  faces.push(faces[5]);
  lines.push('v 900 0 0', 'v 901 0 0', 'v 900 1 0');
  faces.push([lines.length - 2, lines.length - 1, lines.length]);
  return [...lines, ...faces.map((f) => `f ${f.join(' ')}`)].join('\n');
}
function imported(text: string): ImportedMeshData {
  return parseMeshFile(new TextEncoder().encode(text).buffer as ArrayBuffer, {
    name: 'broken.obj',
    format: 'obj',
    unit: 'mm',
  }).mesh;
}
const recommended = (mesh: ImportedMeshData): MeshStage[] =>
  RECOMMENDED_REPAIRS.reduce<MeshStage[]>(
    (stages, kind) => withStage(stages, newStage(kind, mesh)),
    []
  );

describe('repair stage records', () => {
  it('orders repairs before reduction and round-trips every default record', () => {
    expect(MESH_STAGE_ORDER).toEqual([
      'weld',
      'sew',
      'clean',
      'nonmanifold',
      'orient',
      'components',
      'selfintersect',
      'cleanup',
      'holes',
      'remesh',
      'reduce',
      'chart',
    ]);
    const mesh = imported(brokenObj());
    for (const definition of MESH_STAGE_DEFINITIONS) {
      const stage = newStage(definition.kind, mesh);
      expect(validateStage(JSON.parse(JSON.stringify(stage)))).toEqual(stage);
    }
    expect(recommended(mesh).map((s) => s.kind)).toEqual(RECOMMENDED_REPAIRS);
  });
  it('validates switches and region lists strictly', () => {
    const mesh = imported(brokenObj()),
      orient = newStage('orient', mesh),
      cross = newStage('selfintersect', mesh);
    expect(() => validateStage({ ...orient, params: { flipAll: 1 } })).toThrow(/true or false/);
    expect(
      validateStage({ ...cross, params: { marginRings: 2, skipRegions: [0, 3] } }).params
    ).toEqual({ marginRings: 2, skipRegions: [0, 3] });
    for (const bad of [[3, 1], [1, 1], [-1], [0.5], 'x'])
      expect(() =>
        validateStage({ ...cross, params: { marginRings: 1, skipRegions: bad } })
      ).toThrow(/strictly increasing/);
    expect(() => validateStage({ ...cross, params: { marginRings: 5, skipRegions: [] } })).toThrow(
      /\[0, 4\]/
    );
    const weld = newStage('weld', mesh);
    // Default weld tolerance: maximum extent × 1e-5; x spans 300–901 mm including the speck.
    expect(weld.params.toleranceM).toBeCloseTo(0.601 * 1e-5, 15);
  });
});

describe('the recommended repair chain', () => {
  const root = imported(brokenObj());
  it('repairs the synthetic defects and keeps the source record', () => {
    const before = analyzeImportedMesh(root).statistics;
    expect(before.components).toBeGreaterThan(2);
    expect(before.inconsistentEdges).toBeGreaterThan(0);
    expect(before.duplicateTriangles).toBe(1);
    const run = runStageChain(root, recommended(root)),
      mesh = validateImportedMesh(run.mesh),
      after = analyzeImportedMesh(mesh).statistics;
    expect(after.components).toBe(1);
    expect(after.inconsistentEdges).toBe(0);
    expect(after.duplicateTriangles).toBe(0);
    expect(after.nonManifoldEdges).toBe(0);
    expect(after.nonManifoldVertices).toBe(0);
    // One 80 × 40 mm rectangle remains: 8 + 4 + 8 + 4 boundary edges and 64 triangles.
    expect(after.boundaryEdges).toBe(24);
    expect(after.triangles).toBe(64);
    expect(mesh.source.name).toBe('broken.obj');
    expect(run.summaries.map((s) => s.kind)).toEqual(RECOMMENDED_REPAIRS);
    const weld = run.summaries[0].measures.find((m) => m.label === 'Vertices merged');
    expect(weld?.value).toBe(5);
    const orient = run.summaries.find((s) => s.kind === 'orient')!;
    expect(orient.measures.find((m) => m.label === 'Triangles flipped')?.value).toBe(3);
    const pieces = run.summaries.find((s) => s.kind === 'components')!;
    expect(pieces.measures.find((m) => m.label === 'Pieces removed')?.value).toBe(1);
    // Repairs that only rejoin or reorder do not move geometry.
    for (const s of run.summaries)
      for (const m of s.measures)
        if (m.label === 'Measured maximum deviation') expect(m.value).toBeLessThan(1e-12);
  });
  it('is deterministic and keeps the world placement', () => {
    const a = runStageChain(root, recommended(root)),
      b = runStageChain(root, recommended(root));
    expect(a.mesh).toEqual(b.mesh);
    expect(a.mesh.source.centerMeters[0]).toBeCloseTo(0.34, 12);
  });
});
