import { describe, expect, it } from 'vitest';
import { importedMeshSize, parseMeshFile } from '../../src/import/mesh';
import {
  createProject,
  geometryChange,
  historyReducer,
  parseProject,
  scientificSignature,
  serializeProject,
} from '../../src/app/project';
import { chainIsStale, newStage, recipeSignature, runStageChain } from '../../src/mesh/stages';
import { DECIMATION_METHOD } from '../../src/mesh/decimate';
import type { ImportedMeshData, MeshStageChain, ProjectState } from '../../src/core/types';
import { sphere } from '../mesh/fixtures';

// Synthetic sphere of radius 30 mm at (200, 0, 0) mm; not a measured object.
function root(): ImportedMeshData {
  const s = sphere(12, 24, 30),
    lines: string[] = [];
  for (let v = 0; v < s.positions.length / 3; v++)
    lines.push(`v ${s.positions[v * 3] + 200} ${s.positions[v * 3 + 1]} ${s.positions[v * 3 + 2]}`);
  for (let t = 0; t < s.indices.length; t += 3)
    lines.push(`f ${s.indices[t] + 1} ${s.indices[t + 1] + 1} ${s.indices[t + 2] + 1}`);
  return parseMeshFile(new TextEncoder().encode(lines.join('\n')).buffer as ArrayBuffer, {
    name: 'synthetic-sphere.obj',
    format: 'obj',
    unit: 'mm',
  }).mesh;
}
function staged(): ProjectState {
  const base = root(),
    stages = [{ ...newStage('reduce', base), params: { targetTriangles: 120 } }],
    run = runStageChain(base, stages),
    meshStages: MeshStageChain = {
      version: 1,
      root: base,
      stages,
      resultSignature: run.signature,
    };
  return {
    ...createProject(),
    surface: {
      kind: 'mesh',
      mesh: run.mesh,
      meshStages,
      size: importedMeshSize(run.mesh),
      curvature: 0,
      revision: 'staged-project-test',
    },
  };
}

describe('projects with a mesh-stage chain', () => {
  it('round-trips root, recipe and current result; freezes both meshes', () => {
    const project = staged(),
      restored = parseProject(serializeProject(project));
    expect(restored.surface).toEqual(project.surface);
    expect(Object.isFrozen(restored.surface.meshStages!.root)).toBe(true);
    expect(Object.isFrozen(restored.surface.mesh)).toBe(true);
    expect(chainIsStale(restored.surface.meshStages!)).toBe(false);
  });
  it('shares one mesh object when an empty recipe reproduces the root', () => {
    const base = root(),
      project: ProjectState = {
        ...createProject(),
        surface: {
          kind: 'mesh',
          mesh: base,
          meshStages: {
            version: 1,
            root: base,
            raw: {
              name: 'synthetic-scan.ply',
              bytes: 1234,
              vertices: 300_000,
              triangles: 600_000,
              sha256: '0'.repeat(64),
              reduction: { targetTriangles: 200_000, method: DECIMATION_METHOD },
              measuredMaxDeviationM: 1e-4,
              measuredRmsDeviationM: 2e-5,
            },
            stages: [],
            resultSignature: recipeSignature(base, []),
          },
          size: importedMeshSize(base),
          curvature: 0,
          revision: 'shared-root-test',
        },
      },
      restored = parseProject(serializeProject(project));
    expect(restored.surface.meshStages!.root).toBe(restored.surface.mesh);
    expect(restored.surface.meshStages!.raw).toEqual(project.surface.meshStages!.raw);
  });
  it('records the recipe, but not the root geometry, in the method record', () => {
    const project = staged(),
      record = JSON.parse(serializeProject(project)).methodRecord.implementation.surface;
    expect(record.meshStages).toEqual({
      raw: null,
      stages: project.surface.meshStages!.stages,
      knitScaleM: null,
      resultSignature: project.surface.meshStages!.resultSignature,
      currentMeshIsStale: false,
    });
    expect(record.meshStages.root).toBeUndefined();
    const edited = structuredClone(project);
    edited.surface.meshStages!.stages[0].params.targetTriangles = 90;
    expect(
      JSON.parse(serializeProject(edited)).methodRecord.implementation.surface.meshStages
        .currentMeshIsStale
    ).toBe(true);
  });
  it('does not trust a saved signature: an edited recipe loads as stale', () => {
    const file = JSON.parse(serializeProject(staged()));
    file.project.surface.meshStages.stages[0].params.targetTriangles = 100;
    expect(chainIsStale(parseProject(JSON.stringify(file)).surface.meshStages!)).toBe(true);
  });
  it('rejects a chain whose root belongs to another source, version or method', () => {
    const original = JSON.parse(serializeProject(staged()));
    const tamper = (edit: (chain: Record<string, any>) => void) => {
      const file = structuredClone(original);
      edit(file.project.surface.meshStages);
      return () => parseProject(JSON.stringify(file));
    };
    expect(tamper((c) => (c.root.source.name = 'other.obj'))).toThrow(/root source/);
    expect(tamper((c) => (c.root.source.unit = 'cm'))).toThrow(/root source|scale/);
    expect(tamper((c) => (c.version = 2))).toThrow(/version/);
    expect(tamper((c) => (c.stages[0].methodVersion = 'qem/v0'))).toThrow(/method version/);
    expect(tamper((c) => (c.resultSignature = 'not-hex'))).toThrow(/signature/);
    expect(tamper((c) => (c.root.indices[0] = 1e9))).toThrow();
  });
  it('keeps the recipe out of the generation signature and drops it on an analytic choice', () => {
    const project = staged(),
      edited = structuredClone(project);
    edited.surface.meshStages!.stages[0].params.targetTriangles = 90;
    expect(scientificSignature(edited)).toBe(scientificSignature(project));
    const cube = geometryChange(project, { kind: 'cube' });
    expect(cube.surface.meshStages).toBeUndefined();
    expect(cube.surface.mesh).toBeUndefined();
  });
  it('counts a distinct root toward the bounded history', () => {
    let history = {
      past: [] as ProjectState[],
      present: createProject(),
      future: [] as ProjectState[],
    };
    for (let i = 0; i < 10; i++)
      history = historyReducer(history, { type: 'commit', next: staged() });
    const retained = new Set(
      history.past.flatMap((s) => [s.surface.mesh, s.surface.meshStages?.root]).filter(Boolean)
    );
    expect(retained.size).toBeLessThanOrEqual(6);
  });
});
