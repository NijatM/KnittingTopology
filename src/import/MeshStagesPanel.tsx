import { useEffect, useRef, useState } from 'react';
import type {
  ImportedMeshData,
  ImportedMeshReport,
  MeshStage,
  MeshStageChain,
  MeshStageKind,
  MeshStageParam,
  SurfaceSpec,
  Vec3,
} from '../core/types';
import { download } from '../adapters/export';
import { SOFTWARE_CITATION } from '../adapters/citations';
import { exportStageObj, exportStagePly, exportStageStl, stageReportJson } from '../mesh/export';
import { annotationOptions, meshAnnotations } from '../mesh/annotate';
import { importedMeshSize } from './mesh';
import {
  chainIsStale,
  MAX_KNIT_SCALE_M,
  MESH_STAGE_DEFINITIONS,
  MIN_KNIT_SCALE_M,
  newStage,
  RECOMMENDED_REPAIRS,
  recipeSignature,
  stageDefinition,
  withStage,
  type ChartSummary,
  type ParameterSpec,
  type StageSummary,
} from '../mesh/stages';
import type { MeshStageRequest, MeshStageResponse } from '../workers/mesh-stage-protocol';
import './import.css';

// Summaries are measured in this session for a produced mesh; saved projects never carry them.
const summaries = new WeakMap<ImportedMeshData, StageSummary[]>();

interface MeshStagesPanelProps {
  surface: SurfaceSpec;
  revision: number;
  onRecipe: (chain: MeshStageChain) => void;
  onResult: (surface: SurfaceSpec, report: ImportedMeshReport, inputRevision: number) => boolean;
  /** Mark a point (centered meters of the current mesh) in the viewer, or clear it. */
  onMarker?: (point: Vec3 | null) => void;
  /** Larger of the jersey swatch's stitch width and course height, meters, when measured. */
  swatchScaleM?: number;
}
type ExportFormat = 'obj' | 'ply' | 'stl' | 'json';
const EXPORT_LABEL: Record<ExportFormat, string> = {
  obj: 'OBJ',
  ply: 'PLY',
  stl: 'STL',
  json: 'Report',
};

const millimeters = (meters: number) =>
  `${(meters * 1000).toLocaleString('en-US', { maximumSignificantDigits: 4 })} mm`;
const count = (n: number) => n.toLocaleString('en-US');
function describeStage(stage: MeshStage): string {
  const params = Object.entries(stage.params)
    .map(([key, value]) => `${key}=${Array.isArray(value) ? `[${value.join(',')}]` : value}`)
    .join(' ');
  return `${stage.kind}${stage.enabled ? '' : ' (disabled)'} ${params} [${stage.methodVersion}]`;
}
function measureText(m: StageSummary['measures'][number]): string {
  if (m.units === 'm') return millimeters(m.value);
  if (m.units === 'm²')
    return `${(m.value * 1e6).toLocaleString('en-US', { maximumSignificantDigits: 4 })} mm²`;
  if (m.units === '%') return `${m.value.toLocaleString('en-US', { maximumFractionDigits: 1 })} %`;
  return `${count(m.value)} ${m.units}`;
}
const HOLE_STATUS: Record<string, string> = {
  filled: 'filled',
  kept: 'kept open',
  'too-long': 'not filled: longer than the filler limit',
  'not-simple': 'not filled: the loop touches itself or another loop',
  intersecting: 'not filled: the patch would cross the surface',
};
const REGION_STATUS: Record<string, string> = {
  repaired: 'repaired',
  skipped: 'left unchanged',
  reverted: 'restored: the patch still intersected',
  unfilled: 'restored: the hole could not be filled',
};

/** Number input with a local draft, committing only valid values (mm shown, meters stored). */
function NumberParam({
  spec,
  value,
  disabled,
  onCommit,
}: {
  spec: ParameterSpec;
  value: number;
  disabled: boolean;
  onCommit: (value: number) => void;
}) {
  const scale = spec.units === 'mm' ? 1000 : 1,
    shown = (v: number) => String(Number((v * scale).toPrecision(8)));
  const [draft, setDraft] = useState(shown(value)),
    [last, setLast] = useState(value);
  if (value !== last) {
    setLast(value);
    if (Number(draft) / scale !== value) setDraft(shown(value));
  }
  const valid = (v: number) =>
    Number.isFinite(v) &&
    v >= spec.min! &&
    v <= spec.max! &&
    (!spec.integer || Number.isInteger(v));
  return (
    <label className="stage-param">
      {spec.label}
      {spec.units ? ` (${spec.units})` : ''}
      <input
        type="number"
        min={spec.min! * scale}
        max={spec.max! * scale}
        step={spec.integer ? 1 : 'any'}
        value={draft}
        disabled={disabled}
        onChange={(event) => {
          setDraft(event.target.value);
          const v = Number(event.target.value) / scale;
          if (event.target.value.trim() !== '' && valid(v)) onCommit(v);
        }}
      />
    </label>
  );
}

/** Optional knit scale in mm; an empty field clears it. */
function KnitScaleField({
  value,
  swatch,
  disabled,
  onChange,
}: {
  value: number | undefined;
  swatch: number | undefined;
  disabled: boolean;
  onChange: (value: number | undefined) => void;
}) {
  const shown = (v: number | undefined) =>
    v === undefined ? '' : String(Number((v * 1000).toPrecision(8)));
  const [draft, setDraft] = useState(shown(value)),
    [last, setLast] = useState(value);
  if (value !== last) {
    setLast(value);
    setDraft(shown(value));
  }
  const usable = swatch !== undefined && swatch >= MIN_KNIT_SCALE_M && swatch <= MAX_KNIT_SCALE_M;
  return (
    <div className="stage-knit-scale">
      <label className="stage-param">
        Knit scale (mm)
        <input
          type="number"
          min={MIN_KNIT_SCALE_M * 1000}
          max={MAX_KNIT_SCALE_M * 1000}
          step="any"
          value={draft}
          placeholder="not set"
          disabled={disabled}
          onChange={(event) => {
            const text = event.target.value;
            setDraft(text);
            const v = Number(text) / 1000;
            if (!text.trim()) onChange(undefined);
            else if (v >= MIN_KNIT_SCALE_M && v <= MAX_KNIT_SCALE_M) onChange(v);
          }}
        />
      </label>
      <button
        type="button"
        disabled={disabled || !usable}
        title={usable ? undefined : 'Measure the jersey swatch in 05 Knit to use it here.'}
        onClick={() => onChange(swatch)}
      >
        Use swatch
      </button>
      <p className="hint">
        About one loop: gauge-dependent stages (hole filling) use it. “Use swatch” takes the larger
        of the jersey swatch’s stitch width and course height. Empty means not set; nothing is
        invented.
      </p>
    </div>
  );
}

/** Whole-number input that commits only accepted values. */
function IntField({
  value,
  label,
  disabled,
  accept,
}: {
  value: number;
  label: string;
  disabled: boolean;
  accept: (value: number) => boolean;
}) {
  const [draft, setDraft] = useState(String(value)),
    [last, setLast] = useState(value);
  if (value !== last) {
    setLast(value);
    setDraft(String(value));
  }
  return (
    <input
      type="number"
      step={1}
      min={0}
      value={draft}
      disabled={disabled}
      aria-label={label}
      onChange={(event) => {
        setDraft(event.target.value);
        const v = Number(event.target.value);
        if (event.target.value.trim() !== '' && Number.isSafeInteger(v) && v >= 0) accept(v);
      }}
    />
  );
}

/** Opening/slit vertices and corner positions of the last chart run, editable. */
function ChartChoices({
  chart,
  params,
  disabled,
  onChange,
  onShow,
}: {
  chart: ChartSummary;
  params: Record<string, MeshStageParam>;
  disabled: boolean;
  onChange: (params: Record<string, MeshStageParam>) => void;
  onShow?: (point: Vec3) => void;
}) {
  const given = params.endpoints as number[],
    endpoints = given.length === 2 ? given : chart.endpoints,
    chosen = params.corners as number[],
    corners = chosen.length === 4 ? chosen : chart.corners,
    origin = (params.rotate as number) - 1;
  const show = (label: string, p: Vec3) =>
    onShow && (
      <button type="button" aria-label={label} onClick={() => onShow(p)}>
        Show
      </button>
    );
  return (
    <div className="stage-regions" data-testid="chart-choices">
      {chart.endpoints.length === 2 && (
        <>
          <p className="hint">
            Opening or slit vertices (stage-input vertex numbers)
            {given.length ? '' : ', chosen automatically as a far-apart pair'}.
          </p>
          <ol>
            {[0, 1].map((i) => (
              <li key={i}>
                <label>
                  Vertex{' '}
                  <IntField
                    value={endpoints[i]}
                    label={`Endpoint ${i + 1} vertex`}
                    disabled={disabled}
                    accept={(v) => {
                      const next = [...endpoints];
                      next[i] = v;
                      if (next[0] === next[1]) return false;
                      onChange({ endpoints: next });
                      return true;
                    }}
                  />
                </label>
                {show(`Show endpoint ${i + 1}`, chart.endpointPoints[i])}
              </li>
            ))}
          </ol>
        </>
      )}
      {chart.corners.length === 4 && (
        <>
          <p className="hint">
            Corners as positions along the {count(chart.boundaryVertices)} boundary vertices, in
            boundary order{chosen.length ? '' : ' (chosen automatically: sharpest turns)'}. Corner{' '}
            {origin + 1} is the chart origin; sides run counter-clockwise.
          </p>
          <ol>
            {[0, 1, 2, 3].map((i) => (
              <li key={i}>
                <label>
                  Corner {i + 1} at{' '}
                  <IntField
                    value={corners[i]}
                    label={`Corner ${i + 1} position`}
                    disabled={disabled}
                    accept={(v) => {
                      const next = [...corners];
                      next[i] = v;
                      if (
                        !next.every(
                          (c, k) => c < chart.boundaryVertices && (k === 0 || c > next[k - 1])
                        )
                      )
                        return false;
                      onChange({ corners: next });
                      return true;
                    }}
                  />
                </label>
                {show(`Show corner ${i + 1}`, chart.cornerPoints[i])}
              </li>
            ))}
          </ol>
        </>
      )}
      {(given.length > 0 || chosen.length > 0) && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange({ endpoints: [], corners: [] })}
        >
          Automatic choices
        </button>
      )}
    </div>
  );
}

export default function MeshStagesPanel({
  surface,
  revision,
  onRecipe,
  onResult,
  onMarker,
  swatchScaleM,
}: MeshStagesPanelProps) {
  const mesh = surface.mesh!;
  const chain: MeshStageChain = surface.meshStages ?? {
    version: 1,
    root: mesh,
    stages: [],
    resultSignature: recipeSignature(mesh, []),
  };
  const stale = chainIsStale(chain);
  const [busy, setBusy] = useState<string>('');
  const [fraction, setFraction] = useState(0);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState<MeshStageKind>(MESH_STAGE_DEFINITIONS[0].kind);
  const worker = useRef<Worker | null>(null);
  const job = useRef(0);
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  useEffect(
    () => () => {
      worker.current?.terminate();
      worker.current = null;
    },
    [revision]
  );
  const unit = mesh.source.unit;
  const available = MESH_STAGE_DEFINITIONS.filter(
    (d) => !chain.stages.some((s) => s.kind === d.kind)
  );
  const current = summaries.get(mesh);

  const setStages = (stages: MeshStage[]) => onRecipe({ ...chain, stages });
  const environment = chain.knitScaleM !== undefined ? { knitScaleM: chain.knitScaleM } : {};
  const cancel = () => {
    worker.current?.terminate();
    worker.current = null;
    setBusy('');
    setFraction(0);
  };
  const info = (index: number) => ({
    stage:
      index < 0
        ? 'stage 0 (root)'
        : `stage ${index + 1} of ${chain.stages.length}: ${chain.stages[index].kind}`,
    chain: [
      ...(chain.raw
        ? [
            `raw ${chain.raw.name} ${chain.raw.triangles} triangles sha256=${chain.raw.sha256} reduced to ${chain.raw.reduction.targetTriangles} [${chain.raw.reduction.method}] measured max ${chain.raw.measuredMaxDeviationM} m`,
          ]
        : []),
      ...chain.stages.slice(0, index + 1).map(describeStage),
    ],
    application: `Knitting Topology v${SOFTWARE_CITATION.version}`,
  });
  const save = (
    result: ImportedMeshData,
    index: number,
    format: ExportFormat,
    stageSummaries: readonly StageSummary[] = []
  ) => {
    const base = mesh.source.name.replace(/\.[^.]+$/, '') || 'mesh',
      details = info(index),
      annotations =
        format === 'stl'
          ? undefined
          : meshAnnotations(
              result,
              annotationOptions(result.positions, chain.stages, index, chain.knitScaleM)
            );
    if (format === 'json')
      return download(
        stageReportJson(result, details, stageSummaries, {
          ...(chain.knitScaleM !== undefined ? { knitScaleM: chain.knitScaleM } : {}),
          ...(annotations ? { annotations } : {}),
        }),
        `${base}-stage-${index + 1}-report.json`,
        'application/json'
      );
    const name = `${base}-stage-${index + 1}.${format}`;
    if (format === 'obj') download(exportStageObj(result, details, annotations), name, 'model/obj');
    else if (format === 'ply')
      download(exportStagePly(result, details, annotations), name, 'application/octet-stream');
    else download(exportStageStl(result, details), name, 'model/stl');
  };
  const run = (through?: number, format?: ExportFormat) => {
    cancel();
    setError('');
    const id = ++job.current,
      inputRevision = revisionRef.current;
    let started: Worker;
    try {
      started = new Worker(new URL('../workers/mesh-stage.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      setError('The mesh-stage worker could not start.');
      return;
    }
    worker.current = started;
    setBusy(through === undefined ? 'Running stages' : 'Preparing export');
    const finish = () => {
      started.terminate();
      if (worker.current === started) worker.current = null;
      setBusy('');
    };
    started.onerror = (event) => {
      event.preventDefault();
      finish();
      setError('Mesh stages failed in the worker.');
    };
    started.onmessage = ({ data }: MessageEvent<MeshStageResponse>) => {
      if (worker.current !== started || data.jobId !== id || data.inputRevision !== inputRevision)
        return;
      if (revisionRef.current !== inputRevision) return finish();
      if (data.type === 'progress') {
        setFraction(data.fraction);
        setBusy(data.stage);
      } else if (data.type === 'error') {
        finish();
        setError(data.message);
      } else {
        finish();
        if (through !== undefined && format)
          return save(data.mesh, through, format, data.summaries);
        if (!data.report) return;
        summaries.set(data.mesh, data.summaries);
        const mapped = data.report.uvMapping?.status === 'ready';
        const accepted = onResult(
          {
            kind: 'mesh',
            ...(mapped ? { mapping: 'rectangular-obj-uv-v1' as const } : {}),
            mesh: data.mesh,
            meshStages: { ...chain, resultSignature: data.signature },
            size: importedMeshSize(data.mesh),
            curvature: 0,
            revision: `surface-${crypto.randomUUID()}`,
          },
          data.report,
          inputRevision
        );
        if (!accepted) setError('Stage result discarded: the project changed while it ran.');
      }
    };
    const request: MeshStageRequest = {
      type: 'run',
      jobId: id,
      inputRevision,
      root: chain.root,
      stages: chain.stages,
      ...(chain.knitScaleM !== undefined ? { knitScaleM: chain.knitScaleM } : {}),
      ...(through !== undefined ? { through } : {}),
    };
    started.postMessage(request);
  };
  const exportStage = (index: number, format: ExportFormat) => {
    if (index < 0) return save(chain.root, -1, format);
    const current = summaries.get(mesh);
    if (index === chain.stages.length - 1 && !stale && (format !== 'json' || current))
      return save(mesh, index, format, current);
    run(index, format);
  };
  const exportButtons = (index: number) => (
    <span className="stage-exports" role="group" aria-label={`Export stage ${index + 1}`}>
      {(['obj', 'ply', 'stl', 'json'] as const).map((format) => (
        <button
          key={format}
          type="button"
          disabled={!!busy}
          onClick={() => exportStage(index, format)}
        >
          {EXPORT_LABEL[format]}
        </button>
      ))}
    </span>
  );

  return (
    <section className="control-section mesh-stages" data-testid="mesh-stages">
      <h2>
        <span>01.1</span> Mesh stages <i />
      </h2>
      <p className="hint">
        Each stage processes the previous one from the stage-0 root. Exports use the source unit (
        {unit}) and restore the original placement.
      </p>
      <KnitScaleField
        value={chain.knitScaleM}
        swatch={swatchScaleM}
        disabled={!!busy}
        onChange={(knitScaleM) => {
          const { knitScaleM: _old, ...rest } = chain;
          onRecipe(knitScaleM === undefined ? rest : { ...rest, knitScaleM });
        }}
      />
      <ol className="stage-list">
        <li>
          <div className="stage-row">
            <strong>0 · Root</strong>
            <small>
              {count(chain.root.indices.length / 3)} triangles · {chain.root.source.name}
            </small>
            {exportButtons(-1)}
          </div>
          {chain.raw && (
            <p className="hint" data-testid="raw-source">
              Reduced from {count(chain.raw.triangles)} raw triangles ({count(chain.raw.vertices)}{' '}
              vertices, {count(chain.raw.bytes)} bytes, SHA-256 {chain.raw.sha256.slice(0, 12)}…) to
              a target of {count(chain.raw.reduction.targetTriangles)}. Measured raw-vertex distance
              to the reduced surface: max {millimeters(chain.raw.measuredMaxDeviationM)}, RMS{' '}
              {millimeters(chain.raw.measuredRmsDeviationM)}. The raw mesh is not saved.
            </p>
          )}
        </li>
        {chain.stages.map((stage, index) => {
          const definition = stageDefinition(stage.kind),
            lastRun = current?.find((s) => s.kind === stage.kind),
            summary = !stale ? lastRun : undefined;
          const setSkip = (skipRegions: number[]) =>
            setStages(
              withStage(chain.stages, { ...stage, params: { ...stage.params, skipRegions } })
            );
          return (
            <li key={stage.kind} data-testid={`stage-${stage.kind}`}>
              <div className="stage-row">
                <label>
                  <input
                    type="checkbox"
                    checked={stage.enabled}
                    disabled={!!busy}
                    onChange={(event) =>
                      setStages(
                        withStage(chain.stages, { ...stage, enabled: event.target.checked })
                      )
                    }
                  />
                  <strong>
                    {index + 1} · {definition.label}
                  </strong>
                </label>
                <button
                  type="button"
                  disabled={!!busy}
                  aria-label={`Remove ${definition.label} stage`}
                  onClick={() => setStages(chain.stages.filter((s) => s.kind !== stage.kind))}
                >
                  Remove
                </button>
              </div>
              <p className="hint">{definition.description}</p>
              {Object.entries(definition.params).map(([key, spec]) => {
                const set = (value: MeshStageParam) =>
                  setStages(
                    withStage(chain.stages, { ...stage, params: { ...stage.params, [key]: value } })
                  );
                if (spec.type === 'boolean')
                  return (
                    <label key={key} className="stage-param stage-switch">
                      <input
                        type="checkbox"
                        checked={stage.params[key] === true}
                        disabled={!!busy}
                        onChange={(event) => set(event.target.checked)}
                      />
                      {spec.label}
                    </label>
                  );
                if (spec.type === 'indices') return null;
                return (
                  <NumberParam
                    key={key}
                    spec={spec}
                    value={Number(stage.params[key])}
                    disabled={!!busy}
                    onCommit={set}
                  />
                );
              })}
              {lastRun?.regions && lastRun.regions.length > 0 && (
                <div className="stage-regions" data-testid={`regions-${stage.kind}`}>
                  <p className="hint">
                    Regions found in the last run (numbers can change when earlier stages change).
                    Untick a region to leave it unchanged, then run the stages again.
                  </p>
                  <ol>
                    {lastRun.regions.map((region, i) => {
                      const skip = (stage.params.skipRegions as number[] | undefined) ?? [];
                      return (
                        <li key={i}>
                          <label>
                            <input
                              type="checkbox"
                              checked={!skip.includes(i)}
                              disabled={!!busy}
                              aria-label={`Repair region ${i + 1}`}
                              onChange={(event) =>
                                setSkip(
                                  event.target.checked
                                    ? skip.filter((x) => x !== i)
                                    : [...skip, i].sort((a, b) => a - b)
                                )
                              }
                            />
                            {i + 1}: {count(region.triangles)} triangles,{' '}
                            {REGION_STATUS[region.status]}
                          </label>
                          {onMarker && (
                            <button
                              type="button"
                              aria-label={`Show region ${i + 1}`}
                              onClick={() =>
                                onMarker(
                                  region.center.map(
                                    (c, k) => c - mesh.source.centerMeters[k]
                                  ) as Vec3
                                )
                              }
                            >
                              Show
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </div>
              )}
              {lastRun?.holes && lastRun.holes.length > 0 && (
                <div className="stage-regions" data-testid={`holes-${stage.kind}`}>
                  <p className="hint">
                    Boundary loops found in the last run (numbers can change when earlier stages
                    change). Tick a hole to fill it or untick it to keep it open, then run the
                    stages again.
                  </p>
                  <ol>
                    {lastRun.holes.map((hole, i) => {
                      const fill = (stage.params.fill as number[] | undefined) ?? [],
                        keep = (stage.params.keep as number[] | undefined) ?? [],
                        checked = keep.includes(i)
                          ? false
                          : fill.includes(i) || (hole.suggested && !keep.includes(i));
                      const choose = (on: boolean) => {
                        const without = (list: number[]) => list.filter((x) => x !== i),
                          add = (list: number[]) => [...without(list), i].sort((a, b) => a - b);
                        setStages(
                          withStage(chain.stages, {
                            ...stage,
                            params: {
                              ...stage.params,
                              fill: on ? add(fill) : without(fill),
                              keep: on ? without(keep) : add(keep),
                            },
                          })
                        );
                      };
                      return (
                        <li key={i}>
                          <label>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!!busy}
                              aria-label={`Fill hole ${i + 1}`}
                              onChange={(event) => choose(event.target.checked)}
                            />
                            {i + 1}: {count(hole.vertices)} vertices, diameter{' '}
                            {hole.diameterIsBound ? '≤ ' : ''}
                            {millimeters(hole.diameterM)}, perimeter {millimeters(hole.perimeterM)}
                            {hole.suggested ? ' · fill suggested' : ''} · {HOLE_STATUS[hole.status]}
                          </label>
                          {onMarker && (
                            <button
                              type="button"
                              aria-label={`Show hole ${i + 1}`}
                              onClick={() =>
                                onMarker(
                                  hole.center.map((c, k) => c - mesh.source.centerMeters[k]) as Vec3
                                )
                              }
                            >
                              Show
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </div>
              )}
              {stage.kind === 'chart' && lastRun?.chart && (
                <ChartChoices
                  chart={lastRun.chart}
                  params={stage.params}
                  disabled={!!busy}
                  onChange={(params) =>
                    setStages(
                      withStage(chain.stages, { ...stage, params: { ...stage.params, ...params } })
                    )
                  }
                  onShow={
                    onMarker &&
                    ((p: Vec3) =>
                      onMarker(p.map((c, k) => c - mesh.source.centerMeters[k]) as Vec3))
                  }
                />
              )}
              {summary && (
                <ul className="stage-summary">
                  <li>
                    {count(summary.inputTriangles)} → {count(summary.outputTriangles)} triangles
                  </li>
                  {summary.measures.map((m) => (
                    <li key={m.label}>
                      {m.label}: {measureText(m)}
                    </li>
                  ))}
                  {summary.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
              {exportButtons(index)}
            </li>
          );
        })}
      </ol>
      {RECOMMENDED_REPAIRS.some((kind) => !chain.stages.some((s) => s.kind === kind)) && (
        <button
          type="button"
          className="stage-recommended"
          disabled={!!busy}
          onClick={() =>
            setStages(
              RECOMMENDED_REPAIRS.reduce(
                (stages, kind) =>
                  stages.some((s) => s.kind === kind)
                    ? stages
                    : withStage(stages, newStage(kind, chain.root, environment)),
                chain.stages
              )
            )
          }
        >
          Add recommended repairs
        </button>
      )}
      {available.length > 0 && (
        <div className="stage-add">
          <select
            aria-label="Stage to add"
            value={available.some((d) => d.kind === adding) ? adding : available[0].kind}
            disabled={!!busy}
            onChange={(event) => setAdding(event.target.value as MeshStageKind)}
          >
            {available.map((d) => (
              <option key={d.kind} value={d.kind}>
                {d.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!!busy}
            onClick={() => {
              const kind = available.some((d) => d.kind === adding) ? adding : available[0].kind;
              setStages(withStage(chain.stages, newStage(kind, chain.root, environment)));
            }}
          >
            Add stage
          </button>
        </div>
      )}
      <p
        className={stale ? 'stage-state stale' : 'stage-state'}
        role="status"
        data-testid="stage-state"
      >
        {stale
          ? 'Recipe changed: the current mesh is stale. Run the stages to rebuild it from the root.'
          : chain.stages.length
            ? 'The current mesh is the recorded result of this recipe.'
            : 'No processing stages: the current mesh is the stage-0 root.'}
      </p>
      <div className="import-actions">
        <button type="button" disabled={!!busy || !stale} onClick={() => run()}>
          Run stages
        </button>
        {busy && (
          <button type="button" onClick={cancel} aria-label="Cancel mesh stages">
            Cancel
          </button>
        )}
      </div>
      {busy && (
        <>
          <progress max={1} value={fraction} aria-label="Mesh stage progress" />
          <p className="import-status">{busy}</p>
        </>
      )}
      {error && (
        <p className="import-error" role="alert">
          {error} The current mesh is unchanged.
        </p>
      )}
    </section>
  );
}
