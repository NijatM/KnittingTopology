import { analyzeImportedMesh, validateImportedMesh } from '../import/mesh';
import { checkRectangularUV } from '../import/uv-mapping';
import { MAX_KNIT_SCALE_M, MIN_KNIT_SCALE_M, runStageChain, validateStage } from '../mesh/stages';
import type { MeshStageRequest, MeshStageResponse } from './mesh-stage-protocol';

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<MeshStageRequest>) => void) | null;
  postMessage: (message: MeshStageResponse) => void;
};

scope.onmessage = ({ data: request }) => {
  const { jobId, inputRevision } = request;
  const progress = (fraction: number, stage: string) =>
    scope.postMessage({ type: 'progress', jobId, inputRevision, fraction, stage });
  try {
    progress(0.01, 'Checking stage-0 mesh and recipe');
    const root = validateImportedMesh(request.root),
      stages = request.stages.map(validateStage),
      scale = request.knitScaleM;
    if (scale !== undefined && !(scale >= MIN_KNIT_SCALE_M && scale <= MAX_KNIT_SCALE_M))
      throw new Error('The knit scale is out of range.');
    const run = runStageChain(root, stages, {
      through: request.through,
      ...(scale !== undefined ? { knitScaleM: scale } : {}),
      context: { progress: (fraction, stage) => progress(0.02 + 0.88 * fraction, stage) },
    });
    const mesh = validateImportedMesh(run.mesh);
    let report;
    if (request.through === undefined) {
      progress(0.92, 'Checking triangle incidence and geometry');
      report = analyzeImportedMesh(mesh);
      report.uvMapping = checkRectangularUV(mesh);
    }
    progress(1, 'Stages complete');
    scope.postMessage({
      type: 'result',
      jobId,
      inputRevision,
      mesh,
      summaries: run.summaries,
      signature: run.signature,
      ...(report ? { report } : {}),
      ...(request.through !== undefined ? { through: request.through } : {}),
    });
  } catch (error) {
    scope.postMessage({
      type: 'error',
      jobId,
      inputRevision,
      message: error instanceof Error ? error.message : 'Mesh stages failed.',
    });
  }
};
