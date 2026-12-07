import {
  analyzeImportedMesh,
  importedMeshSize,
  parseRawMesh,
  validateImportedMesh,
  withinWorkingLimits,
} from '../import/mesh';
import { reduceRawImport } from '../import/reduce-import';
import { checkRectangularUV } from '../import/uv-mapping';
import type { ImportedMeshData, MeshStageChain, SurfaceSpec } from '../core/types';
import type { MeshWorkerRequest, ImportResponse } from './import-protocol';

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<MeshWorkerRequest>) => void) | null;
  postMessage: (message: ImportResponse) => void;
};

async function sha256(data: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

scope.onmessage = async ({ data: request }) => {
  const { jobId, inputRevision } = request;
  const progress = (fraction: number, stage: string) =>
    scope.postMessage({ type: 'progress', jobId, inputRevision, fraction, stage });
  try {
    if (request.type === 'analyze') {
      progress(0.1, 'Checking saved mesh data');
      const mesh = validateImportedMesh(request.mesh);
      progress(0.3, 'Checking triangle incidence and geometry');
      const report = analyzeImportedMesh(mesh);
      report.uvMapping = checkRectangularUV(mesh);
      scope.postMessage({ type: 'analysis', jobId, inputRevision, report });
      return;
    }
    const { data, name, format, unit } = request;
    progress(0.02, 'Parsing surface file');
    const bytes = data.byteLength,
      digest = request.reduce ? await sha256(data) : '';
    const raw = parseRawMesh(
      data,
      { name, format, unit },
      {
        progress: (fraction, stage) =>
          progress(0.02 + (request.reduce ? 0.08 : 0.63) * fraction, stage),
      }
    );
    let mesh: ImportedMeshData, meshStages: MeshStageChain | undefined;
    if (request.reduce) {
      ({ mesh, chain: meshStages } = reduceRawImport(
        raw,
        { bytes, sha256: digest },
        request.reduce.targetTriangles,
        {
          progress: (fraction, stage) => progress(fraction * 0.9, stage),
        }
      ));
    } else if (!withinWorkingLimits(raw)) {
      scope.postMessage({
        type: 'over-limit',
        jobId,
        inputRevision,
        source: {
          name,
          bytes,
          vertices: raw.positions.length / 3,
          triangles: raw.indices.length / 3,
        },
      });
      return;
    } else {
      progress(0.68, 'Validating mesh data');
      mesh = validateImportedMesh(raw);
    }
    progress(0.92, 'Checking triangle incidence and geometry');
    const report = analyzeImportedMesh(mesh);
    report.uvMapping = checkRectangularUV(mesh);
    const surface: SurfaceSpec = {
      kind: 'mesh',
      ...(report.uvMapping.status === 'ready' ? { mapping: 'rectangular-obj-uv-v1' as const } : {}),
      mesh,
      ...(meshStages ? { meshStages } : {}),
      size: importedMeshSize(mesh),
      curvature: 0,
      revision: crypto.randomUUID(),
    };
    progress(
      1,
      report.uvMapping.status === 'ready' ? 'Supplied UV mapping ready' : 'Surface inspection ready'
    );
    scope.postMessage({ type: 'result', jobId, inputRevision, surface, report });
  } catch (error) {
    scope.postMessage({
      type: 'error',
      jobId,
      inputRevision,
      message: error instanceof Error ? error.message : 'Surface import failed.',
    });
  }
};
