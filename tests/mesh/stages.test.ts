import { describe, expect, it } from 'vitest';
import type { ImportedMeshData } from '../../src/core/types';
import { importedMeshSize, parseMeshFile, validateImportedMesh } from '../../src/import/mesh';
import { DECIMATION_METHOD } from '../../src/mesh/decimate';
import {
  exportStageObj,
  exportStagePly,
  exportStageStl,
  sourceCoordinates,
} from '../../src/mesh/export';
import {
  chainIsStale,
  newStage,
  recenter,
  recipeSignature,
  runStageChain,
  validateMeshStageChain,
  validateStage,
  withStage,
} from '../../src/mesh/stages';
import { grid, sphere } from './fixtures';

// Synthetic sphere of radius 40 mm placed at (1000, -250, 75) mm, written as OBJ.
function sphereObj(rings = 24, segments = 48): string {
  const s = sphere(rings, segments, 40);
  const lines: string[] = [];
  for (let v = 0; v < s.positions.length / 3; v++)
    lines.push(
      `v ${s.positions[v * 3] + 1000} ${s.positions[v * 3 + 1] - 250} ${s.positions[v * 3 + 2] + 75}`
    );
  for (let t = 0; t < s.indices.length; t += 3)
    lines.push(`f ${s.indices[t] + 1} ${s.indices[t + 1] + 1} ${s.indices[t + 2] + 1}`);
  return lines.join('\n');
}
const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
function imported(text = sphereObj()): ImportedMeshData {
  return parseMeshFile(encode(text), { name: 'synthetic-sphere.obj', format: 'obj', unit: 'mm' })
    .mesh;
}
const info = {
  stage: 'stage 1 of 1: reduce',
  chain: ['reduce targetTriangles=500'],
  application: 'test',
};

describe('recentering keeps the source placement', () => {
  it('moves the midpoint to zero and the offset into centerMeters', () => {
    const positions = [1, 2, 3, 5, 2, 3, 1, 8, 4],
      { positions: centered, center } = recenter(positions, [10, 20, 30]);
    expect(center).toEqual([13, 25, 33.5]);
    centered.forEach((v, i) =>
      expect(v + center[i % 3]).toBeCloseTo(positions[i] + [10, 20, 30][i % 3], 12)
    );
  });
});

describe('reduce stage', () => {
  const root = imported();
  const stages = [{ ...newStage('reduce', root), params: { targetTriangles: 500 } }];
  it('produces a valid stored mesh with the same source record and measured deviation', () => {
    const run = runStageChain(root, stages);
    expect(validateImportedMesh(run.mesh)).toEqual(run.mesh);
    expect(run.mesh.indices.length / 3).toBeLessThanOrEqual(500);
    expect(run.mesh.source.name).toBe('synthetic-sphere.obj');
    expect(run.mesh.source.unit).toBe('mm');
    const [summary] = run.summaries;
    expect(summary).toMatchObject({
      kind: 'reduce',
      inputTriangles: 2208,
      outputTriangles: run.mesh.indices.length / 3,
    });
    const max = summary.measures.find((m) => m.label === 'Measured maximum deviation')!;
    expect(max.units).toBe('m');
    // Synthetic radius 0.04 m: the sag of ~500 triangles is below 1.5 mm.
    expect(max.value).toBeGreaterThan(0);
    expect(max.value).toBeLessThan(0.0015);
    // Placement is preserved: the world-space bounding box stays around the source offset.
    const world = sourceCoordinates(run.mesh);
    const xs = Array.from({ length: world.length / 3 }, (_, v) => world[v * 3]);
    expect(Math.min(...xs)).toBeGreaterThan(955);
    expect(Math.max(...xs)).toBeLessThan(1045);
  });
  it('is reproducible and signs the recipe', () => {
    const a = runStageChain(root, stages),
      b = runStageChain(root, stages);
    expect(a.mesh).toEqual(b.mesh);
    expect(a.signature).toBe(recipeSignature(root, stages));
    expect(a.signature).toMatch(/^[0-9a-f]{16}$/);
    const edited = [{ ...stages[0], params: { targetTriangles: 400 } }];
    expect(recipeSignature(root, edited)).not.toBe(a.signature);
    const chain = { version: 1 as const, root, stages, resultSignature: a.signature };
    expect(chainIsStale(chain)).toBe(false);
    expect(chainIsStale({ ...chain, stages: edited })).toBe(true);
  });
  it('skips disabled stages and keeps the root object when nothing runs', () => {
    const run = runStageChain(root, [{ ...stages[0], enabled: false }]);
    expect(run.mesh).toBe(root);
    expect(run.summaries).toEqual([]);
  });
  it('validates stage records strictly', () => {
    expect(validateStage(stages[0])).toEqual(stages[0]);
    expect(() => validateStage({ ...stages[0], kind: 'unknown' })).toThrow(/unknown stage kind/);
    expect(() => validateStage({ ...stages[0], methodVersion: 'qem/v0' })).toThrow(
      /method version/
    );
    expect(() => validateStage({ ...stages[0], params: { targetTriangles: 3 } })).toThrow(
      /\[4, 200000\]/
    );
    expect(() => validateStage({ ...stages[0], params: { targetTriangles: 10.5 } })).toThrow(
      /integer/
    );
    expect(() =>
      validateStage({ ...stages[0], params: { targetTriangles: 10, extra: 1 } })
    ).toThrow(/exactly/);
    expect(withStage([], stages[0])).toEqual(stages);
    expect(
      withStage(stages, { ...stages[0], params: { targetTriangles: 9 } })[0].params.targetTriangles
    ).toBe(9);
  });
  it('round-trips a saved chain through JSON and rejects a mismatched source', () => {
    const run = runStageChain(root, stages),
      chain = {
        version: 1,
        root,
        raw: {
          name: 'scan.ply',
          bytes: 123456,
          vertices: 300000,
          triangles: 600000,
          sha256: 'a'.repeat(64),
          reduction: { targetTriangles: 200000, method: DECIMATION_METHOD },
          measuredMaxDeviationM: 0.0002,
          measuredRmsDeviationM: 0.00005,
        },
        stages,
        resultSignature: run.signature,
      };
    const restored = validateMeshStageChain(
      JSON.parse(JSON.stringify(chain)),
      run.mesh,
      validateImportedMesh
    );
    expect(restored).toEqual(chain);
    const other = imported(sphereObj(10, 20));
    expect(() =>
      validateMeshStageChain(
        chain,
        { ...other, source: { ...other.source, name: 'other.obj' } },
        validateImportedMesh
      )
    ).toThrow(/root source record/);
    expect(() =>
      validateMeshStageChain({ ...chain, version: 2 }, run.mesh, validateImportedMesh)
    ).toThrow(/version/);
    expect(() =>
      validateMeshStageChain(
        { ...chain, raw: { ...chain.raw, sha256: 'xyz' } },
        run.mesh,
        validateImportedMesh
      )
    ).toThrow(/raw source/);
    expect(() =>
      validateMeshStageChain(
        { ...chain, raw: { ...chain.raw, measuredRmsDeviationM: 1 } },
        run.mesh,
        validateImportedMesh
      )
    ).toThrow(/raw source/);
  });
});

describe('stage exports in source units and placement', () => {
  const root = imported(),
    size = importedMeshSize(root);
  const close = (a: ImportedMeshData, b: ImportedMeshData, relative: number) => {
    expect(a.indices).toEqual(b.indices);
    a.positions.forEach((v, i) =>
      expect(
        Math.abs(v + a.source.centerMeters[i % 3] - b.positions[i] - b.source.centerMeters[i % 3])
      ).toBeLessThanOrEqual(size * relative)
    );
  };
  it('OBJ re-imports to the same geometry and records provenance comments', () => {
    const text = exportStageObj(root, info);
    expect(text.split('\n').slice(0, 7)).toEqual([
      '# Knitting Topology mesh stage export (test)',
      '# Source: synthetic-sphere.obj (obj)',
      '# Stage: stage 1 of 1: reduce',
      '# Recipe: reduce targetTriangles=500',
      '# Units: mm; coordinates restored to the source placement',
      '# Processed geometry; reported deviations are measured vertex-to-surface distances, not fabrication tolerances.',
      'v 1000 -250 115',
    ]);
    close(
      parseMeshFile(encode(text), { name: 'a.obj', format: 'obj', unit: 'mm' }).mesh,
      root,
      1e-12
    );
  });
  it('OBJ keeps UVs', () => {
    const g = grid(3),
      text = [
        ...Array.from(
          { length: g.positions.length / 3 },
          (_, v) => `v ${g.positions.slice(v * 3, v * 3 + 3).join(' ')}`
        ),
        ...Array.from(
          { length: g.uvs!.length / 2 },
          (_, v) => `vt ${g.uvs!.slice(v * 2, v * 2 + 2).join(' ')}`
        ),
        ...Array.from(
          { length: g.indices.length / 3 },
          (_, t) =>
            `f ${g.indices
              .slice(t * 3, t * 3 + 3)
              .map((i) => `${i + 1}/${i + 1}`)
              .join(' ')}`
        ),
      ].join('\n'),
      mesh = parseMeshFile(encode(text), { name: 'g.obj', format: 'obj', unit: 'm' }).mesh,
      again = parseMeshFile(encode(exportStageObj(mesh, info)), {
        name: 'g.obj',
        format: 'obj',
        unit: 'm',
      }).mesh;
    expect(again.uvs).toEqual(mesh.uvs);
  });
  it('binary PLY re-imports with double precision', () => {
    const again = parseMeshFile(exportStagePly(root, info), {
      name: 'a.ply',
      format: 'ply',
      unit: 'mm',
    }).mesh;
    expect(again.source.format).toBe('ply-binary');
    expect(again.source.importLog).toBeUndefined();
    close(again, root, 1e-12);
  });
  it('binary STL re-imports at float32 precision and does not start with "solid"', () => {
    const data = exportStageStl(root, info);
    expect(new TextDecoder().decode(new Uint8Array(data, 0, 5))).not.toBe('solid');
    const again = parseMeshFile(data, { name: 'a.stl', format: 'stl', unit: 'mm' }).mesh;
    expect(again.source.format).toBe('stl-binary');
    expect(again.indices.length).toBe(root.indices.length);
    // float32 at a 1000 mm offset: spacing 6.1e-5 mm, i.e. about 1e-6 of the 80 mm extent.
    const a = sourceCoordinates(again),
      b = sourceCoordinates(root);
    // STL welding renumbers vertices; compare the first triangle's corners.
    for (let k = 0; k < 3; k++)
      for (let i = 0; i < 3; i++)
        expect(Math.abs(a[again.indices[k] * 3 + i] - b[root.indices[k] * 3 + i])).toBeLessThan(
          1e-4
        );
  });
});
