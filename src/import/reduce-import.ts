import type {
  GenerationContext,
  ImportedMeshData,
  MeshRawSource,
  MeshStageChain,
} from '../core/types';
import { buildTriangleBvh, measuredDeviation } from '../mesh/bvh';
import { decimateMesh, DECIMATION_METHOD } from '../mesh/decimate';
import { derivedMesh, MAX_STAGE_TRIANGLES, recipeSignature } from '../mesh/stages';
import {
  MAX_IMPORTED_TRIANGLES,
  MAX_IMPORTED_VERTICES,
  validateImportedMesh,
  type RawMesh,
} from './mesh';

/**
 * Reduce an over-limit raw source to working size before stage 0. The raw geometry stays in the
 * session; the chain records its counts, SHA-256 and the measured maximum and RMS distance from
 * every used raw vertex to the reduced surface.
 */
export function reduceRawImport(
  raw: RawMesh,
  file: { bytes: number; sha256: string },
  targetTriangles: number,
  context?: GenerationContext
): { mesh: ImportedMeshData; chain: MeshStageChain } {
  if (
    !Number.isInteger(targetTriangles) ||
    targetTriangles < 4 ||
    targetTriangles > MAX_STAGE_TRIANGLES
  )
    throw new Error(
      `Mesh import: target triangles must be an integer in [4, ${MAX_STAGE_TRIANGLES}]`
    );
  const stage = (fraction: number, label: string) => context?.progress?.(fraction, label);
  const result = decimateMesh(
    { positions: raw.positions, indices: raw.indices, uvs: raw.uvs },
    {
      targetTriangles,
      context: {
        cancelled: context?.cancelled,
        progress: (fraction) => stage(0.1 + 0.7 * fraction, 'Reducing to working size'),
      },
    }
  );
  if (
    result.indices.length / 3 > MAX_IMPORTED_TRIANGLES ||
    result.positions.length / 3 > MAX_IMPORTED_VERTICES
  )
    throw new Error(
      `Mesh import: reduction stopped at ${result.indices.length / 3} triangles because further collapses would break locked boundary or non-manifold elements; the working limit is ${MAX_IMPORTED_TRIANGLES}.`
    );
  const source: ImportedMeshData = { ...raw, positions: raw.positions };
  const mesh = validateImportedMesh(
    derivedMesh(source, result.positions, result.indices, result.uvs)
  );
  const used = new Uint8Array(raw.positions.length / 3);
  for (const v of raw.indices) used[v] = 1;
  const usedList: number[] = [];
  used.forEach((u, v) => u && usedList.push(v));
  // Raw positions are centered at the raw midpoint; shift them into the reduced frame.
  const shift = raw.source.centerMeters.map((c, axis) => c - mesh.source.centerMeters[axis]),
    rawShifted = new Float64Array(raw.positions.length);
  for (let i = 0; i < rawShifted.length; i++) rawShifted[i] = raw.positions[i] + shift[i % 3];
  const deviation = measuredDeviation(
    rawShifted,
    usedList,
    buildTriangleBvh(mesh.positions, mesh.indices),
    (f) => stage(0.8 + 0.18 * f, 'Measuring deviation from the raw surface')
  );
  const record: MeshRawSource = {
    name: raw.source.name,
    bytes: file.bytes,
    vertices: raw.positions.length / 3,
    triangles: raw.indices.length / 3,
    sha256: file.sha256,
    reduction: { targetTriangles, method: DECIMATION_METHOD },
    measuredMaxDeviationM: deviation.max,
    measuredRmsDeviationM: deviation.rms,
  };
  return {
    mesh,
    chain: {
      version: 1,
      root: mesh,
      raw: record,
      stages: [],
      resultSignature: recipeSignature(mesh, []),
    },
  };
}
