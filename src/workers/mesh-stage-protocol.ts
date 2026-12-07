import type { ImportedMeshData, ImportedMeshReport, MeshStage } from '../core/types';
import type { StageSummary } from '../mesh/stages';

export interface MeshStageRequest {
  type: 'run';
  jobId: number;
  inputRevision: number;
  root: ImportedMeshData;
  stages: MeshStage[];
  /** Chain knit scale, meters (absent: unset). */
  knitScaleM?: number;
  /** Run through this stage index (inclusive) for an intermediate export; default: all. */
  through?: number;
}
export type MeshStageResponse =
  | { type: 'progress'; jobId: number; inputRevision: number; fraction: number; stage: string }
  | {
      type: 'result';
      jobId: number;
      inputRevision: number;
      mesh: ImportedMeshData;
      summaries: StageSummary[];
      signature: string;
      /** Present for complete runs: analysis and chart screening of the new current mesh. */
      report?: ImportedMeshReport;
      through?: number;
    }
  | { type: 'error'; jobId: number; inputRevision: number; message: string };
