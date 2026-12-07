import { describe, expect, it } from 'vitest';
import type { ImportedMeshData } from '../../src/core/types';
import { parseMeshFile } from '../../src/import/mesh';
import { annotationOptions, meshAnnotations, VERTEX_FLAG } from '../../src/mesh/annotate';
import {
  exportStageObj,
  exportStagePly,
  STAGE_REPORT_FORMAT,
  stageReportJson,
} from '../../src/mesh/export';
import { newStage, runStageChain } from '../../src/mesh/stages';
import { objText, type TestMesh } from './fixtures';

// Synthetic analytic meshes only.
function imported(mesh: TestMesh, name = 'annotate.obj'): ImportedMeshData {
  return parseMeshFile(new TextEncoder().encode(objText(mesh)).buffer as ArrayBuffer, {
    name,
    format: 'obj',
    unit: 'm',
  }).mesh;
}
/** Open tube of radius 1 and height 2, outward winding. */
function tube(rings: number, segments: number): TestMesh {
  const positions: number[] = [],
    indices: number[] = [];
  for (let r = 0; r <= rings; r++)
    for (let s = 0; s < segments; s++) {
      const a = (2 * Math.PI * s) / segments;
      positions.push(Math.cos(a), Math.sin(a), (2 * r) / rings - 1);
    }
  for (let r = 0; r < rings; r++)
    for (let s = 0; s < segments; s++) {
      const a = r * segments + s,
        b = r * segments + ((s + 1) % segments);
      indices.push(a, b, b + segments, a, b + segments, a + segments);
    }
  return { positions, indices };
}
function cube(): TestMesh {
  const positions = [
    [0, 0, 0],
    [1, 0, 0],
    [1, 1, 0],
    [0, 1, 0],
    [0, 0, 1],
    [1, 0, 1],
    [1, 1, 1],
    [0, 1, 1],
  ].flat();
  const quads = [
    [0, 3, 2, 1],
    [4, 5, 6, 7],
    [0, 1, 5, 4],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 0, 4, 7],
  ];
  return { positions, indices: quads.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]) };
}
function chartedTube() {
  const root = imported(tube(4, 16)),
    stages = [newStage('chart', root)];
  return { root, stages, run: runStageChain(root, stages) };
}
const buffer = (data: string | ArrayBuffer) =>
  typeof data === 'string' ? (new TextEncoder().encode(data).buffer as ArrayBuffer) : data;

describe('export annotations', () => {
  it('splits a charted tube boundary into rims and cut copies with four corners', () => {
    const { stages, run } = chartedTube(),
      mesh = run.mesh,
      a = meshAnnotations(mesh, annotationOptions(mesh.positions, stages, 0));
    expect(mesh.uvs).toBeDefined();
    expect(a.boundary).toHaveLength(2);
    expect(a.cut).toHaveLength(2);
    // Each cut copy runs along the tube between the rims: 4 edges, z from -1 to 1.
    for (const line of a.cut) {
      expect(line).toHaveLength(5);
      const z = line.map((v) => mesh.positions[v * 3 + 2] + mesh.source.centerMeters[2]);
      expect(Math.abs(z[0] - z[4])).toBeCloseTo(2, 12);
    }
    // Rims stay on z = ±1.
    for (const line of a.boundary) {
      const z = line.map((v) => mesh.positions[v * 3 + 2] + mesh.source.centerMeters[2]);
      expect(Math.max(...z) - Math.min(...z)).toBeLessThan(1e-12);
    }
    expect(a.corners).toHaveLength(4);
    expect(a.corners.map((v) => [mesh.uvs![v * 2], mesh.uvs![v * 2 + 1]])).toEqual([
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ]);
    for (const v of a.corners) expect(a.flags[v] & VERTEX_FLAG.cut).toBeTruthy();
    expect(a.crease).toHaveLength(0);
    expect(a.flippedTriangles).toBe(0);
    expect(Math.min(...a.scaleMin!)).toBeGreaterThan(0);
    for (let t = 0; t < a.scaleMin!.length; t++)
      expect(a.scaleMax![t]).toBeGreaterThanOrEqual(a.scaleMin![t]);
  });

  it('chains cube edges into twelve crease lines and drops short noise', () => {
    const mesh = cube(),
      a = meshAnnotations(mesh, { creaseAngleRad: Math.PI / 3, minCreaseLineM: 0.1 });
    expect(a.crease).toHaveLength(12);
    expect(a.crease.every((line) => line.length === 2)).toBe(true);
    expect(a.boundary).toHaveLength(0);
    expect(a.corners).toHaveLength(0);
    expect(a.scaleMin).toBeUndefined();
    const long = meshAnnotations(mesh, { creaseAngleRad: Math.PI / 3, minCreaseLineM: 1.5 });
    expect(long.crease).toHaveLength(0);
    // Options: 60° by default, the stage's crease angle when a cleanup or remesh stage ran.
    const root = imported(mesh),
      remesh = newStage('remesh', root);
    remesh.params.creaseAngle = 30;
    expect(annotationOptions(root.positions, [], -1, 0.01)).toEqual({
      creaseAngleRad: Math.PI / 3,
      minCreaseLineM: 0.02,
    });
    expect(annotationOptions(root.positions, [remesh], 0).creaseAngleRad).toBeCloseTo(
      Math.PI / 6,
      15
    );
    expect(annotationOptions(root.positions, [remesh], 0).minCreaseLineM).toBeCloseTo(
      (2 * Math.sqrt(3)) / 100,
      15
    );
  });

  it('writes annotated OBJ, PLY and a stage report that import or parse again', () => {
    const { stages, run } = chartedTube(),
      mesh = run.mesh,
      a = meshAnnotations(mesh, annotationOptions(mesh.positions, stages, 0)),
      info = { stage: 'stage 1 of 1: chart', chain: ['chart'], application: 'test' };
    const obj = exportStageObj(mesh, info, a);
    expect(obj).toMatch(/\ng surface\nf \d+\/\d+ /);
    expect(obj).toMatch(/\ng boundary\nl \d+ \d+/);
    expect(obj).toMatch(/\ng cut\nl \d+ \d+/);
    expect(obj).toMatch(/\ng corners\np \d+ \d+ \d+ \d+\n$/);
    const fromObj = parseMeshFile(buffer(obj), { name: 'a.obj', format: 'obj', unit: 'm' }).mesh;
    expect(fromObj.positions.length).toBe(mesh.positions.length);
    expect(fromObj.indices).toEqual(mesh.indices);
    expect(fromObj.uvs).toEqual(mesh.uvs);
    expect(fromObj.source.importLog?.map((e) => e.code)).toEqual(['obj-statements-ignored']);

    const ply = exportStagePly(mesh, info, a),
      text = new TextDecoder().decode(new Uint8Array(ply, 0, 4000));
    expect(text).toContain('property double texture_u');
    expect(text).toContain('property uchar corner');
    expect(text).toContain('property float scale_max');
    const fromPly = parseMeshFile(ply, { name: 'a.ply', format: 'ply', unit: 'm' }).mesh;
    expect(fromPly.indices).toEqual(mesh.indices);
    for (let i = 0; i < mesh.positions.length; i++)
      expect(fromPly.positions[i] + fromPly.source.centerMeters[i % 3]).toBeCloseTo(
        mesh.positions[i] + mesh.source.centerMeters[i % 3],
        12
      );
    expect(fromPly.source.importLog?.map((e) => e.code)).toEqual(['ply-properties-ignored']);

    const report = JSON.parse(stageReportJson(mesh, info, run.summaries, { annotations: a }));
    expect(report.format).toBe(STAGE_REPORT_FORMAT);
    expect(report.stages).toHaveLength(1);
    expect(report.stages[0].kind).toBe('chart');
    expect(report.knitScaleM).toBeNull();
    expect(report.annotations).toMatchObject({ cutPolylines: 2, boundaryPolylines: 2, corners: 4 });
    expect(JSON.stringify(report)).not.toMatch(/"flags"|"scaleMin"/);
  });
});
