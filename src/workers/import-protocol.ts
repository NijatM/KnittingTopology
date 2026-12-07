import type { ImportedMeshData, ImportedMeshReport, MeshUnit, SurfaceSpec } from '../core/types';

export interface ImportRequest {
  type: 'import';
  jobId: number;
  inputRevision: number;
  data: ArrayBuffer;
  name: string;
  format: 'obj' | 'stl' | 'ply';
  unit: MeshUnit;
  /** Required for sources above the working limits: reduce before stage 0. */
  reduce?: { targetTriangles: number };
}

export interface AnalyzeMeshRequest {
  type: 'analyze';
  jobId: number;
  inputRevision: number;
  mesh: ImportedMeshData;
}

export type MeshWorkerRequest = ImportRequest | AnalyzeMeshRequest;

/** Counts of a parsed source that exceeds the stored working limits. */
export interface OverLimitSource {
  name: string;
  bytes: number;
  vertices: number;
  triangles: number;
}

export type ImportResponse =
  | { type: 'progress'; jobId: number; inputRevision: number; fraction: number; stage: string }
  | {
      type: 'result';
      jobId: number;
      inputRevision: number;
      surface: SurfaceSpec;
      report: ImportedMeshReport;
    }
  | { type: 'over-limit'; jobId: number; inputRevision: number; source: OverLimitSource }
  | { type: 'analysis'; jobId: number; inputRevision: number; report: ImportedMeshReport }
  | { type: 'error'; jobId: number; inputRevision: number; message: string };

export function acceptsImportResult(
  activeJobId: number | null,
  currentRevision: number,
  message: Pick<ImportResponse, 'jobId' | 'inputRevision'>
): boolean {
  return activeJobId === message.jobId && currentRevision === message.inputRevision;
}
