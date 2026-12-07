// Inspector "Knit" tab: program summary, provenance, checks, exports, measurement table and lab rules.
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from 'react';
import type { KnitSettings, PatternGraph, SurfaceSpec, SwatchEntry } from '../../core/types';
import type { ViewerSelection } from '../../viewer/types';
import type { KnitBuild } from '../../knit/program';
import { BASIC, TWO, settingsKey } from '../../knit/keys';
import { structuresForKey, type Structure } from '../../knit/structures';
import { SOURCE } from '../../knit/rasterize';
import { bmpBytes, grammarJson } from '../../knit/files';
import { knitReport } from '../../knit/report';
import { knitMesh, knitMeshObj } from '../../knit/quad-mesh';
import { SOFTWARE_CITATION } from '../../adapters/citations';
import {
  CALIBRATION_FIELDS,
  MEASUREMENT_STATES,
  measurementStateLabel,
  parseSwatchFile,
  SPACING_RANGE,
  swatchFileText,
  validateSwatches,
} from '../../knit/gauge';
import { download, projectFilename } from '../../adapters/export';
import { loopText } from './provenance';
import { referencesBibtex, referencesCSL } from '../../learning/citations';
import KeyEditor from './KeyEditor';
import TileEditor from './TileEditor';
import KnitAssessment from './KnitAssessment';
import KnitGraphStages from './KnitGraphStages';
import type { GraphEditState } from './graph-edit';
import KnitPatches from './KnitPatches';
import type { PatchLayoutState } from './patch-layout';
import type { ChartWindow } from '../../knit/shape-types';
import { patchLabel, type PatchBuild } from '../../knit/patches';
import KnitWorkflowLesson from '../../learning/KnitWorkflowLesson';
import KnitZones from './KnitZones';
import KnitRecipes from './KnitRecipes';
import KnitLayers from './KnitLayers';
import KnitSequence from './KnitSequence';
import type { ZoneLayoutState } from './zone-layout';
import type { ZoneMarks } from '../../knit/zones';

interface Props {
  build: KnitBuild;
  previewOutdated: boolean;
  needsMeasurement: boolean;
  measurementRequest: number;
  onMeasurementSaved: () => void;
  settings: KnitSettings;
  swatches: SwatchEntry[];
  graph: PatternGraph | null;
  projectName: string;
  surface: SurfaceSpec;
  surfaceSize: number;
  hover: number | null;
  selection: ViewerSelection | null;
  onSettings: (next: KnitSettings, coalesceKey?: string) => void;
  onSwatches: (next: SwatchEntry[]) => void;
  onMark: (cells: number[] | null) => void;
  graphEdit?: GraphEditState;
  /** Computational patches: the layout state, every piece and seam of the accepted build, and the
   * selected patch's chart rectangle (`settings` is then that patch's view). */
  patches?: PatchLayoutState;
  patchBuild?: Omit<PatchBuild, 'piece'>;
  window?: ChartWindow;
  /** Feature zones: the drawing state and their cells in the program shown. */
  zones?: ZoneLayoutState;
  zoneMarks?: ZoneMarks | null;
}

const mm = (m: number) => +(m * 1000).toFixed(4);

function SwatchForm({
  structures: STRUCTURES,
  entry,
  taken,
  onSave,
  onRemove,
  needed = false,
  request = 0,
}: {
  structures: readonly Structure[];
  entry: SwatchEntry | null;
  taken: Set<string>;
  onSave: (e: SwatchEntry) => string | null;
  onRemove?: () => void;
  needed?: boolean;
  request?: number;
}) {
  const blank = {
    structure: STRUCTURES.find((s) => !taken.has(s.id))?.id ?? 'jersey',
    width: '',
    height: '',
    date: '',
    gauge: '',
    yarn: '',
    stitchLength: '',
    note: '',
    state: '',
    machine: '',
    knitPoint: '',
    yarnTension: '',
    knittingSpeed: '',
    protocol: '',
  };
  const [d, setD] = useState(
    entry
      ? {
          structure: entry.structure,
          width: String(mm(entry.stitchWidth)),
          height: String(mm(entry.courseHeight)),
          date: entry.date ?? '',
          gauge: entry.gauge ?? '',
          yarn: entry.yarn ?? '',
          stitchLength: entry.stitchLength ?? '',
          note: entry.note ?? '',
          state: entry.calibration?.state ?? '',
          machine: entry.calibration?.machine ?? '',
          knitPoint: entry.calibration?.knitPoint ?? '',
          yarnTension: entry.calibration?.yarnTension ?? '',
          knittingSpeed: entry.calibration?.knittingSpeed ?? '',
          protocol: entry.calibration?.protocol ?? '',
        }
      : blank
  );
  const [error, setError] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const form = useRef<HTMLDivElement>(null);
  const structureField = useRef<HTMLSelectElement>(null);
  const widthField = useRef<HTMLInputElement>(null);
  const heightField = useRef<HTMLInputElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const id = useId();
  const validSpacing = (text: string) =>
    text.trim() !== '' &&
    Number.isFinite(Number(text)) &&
    Number(text) / 1000 >= SPACING_RANGE[0] &&
    Number(text) / 1000 <= SPACING_RANGE[1];
  const widthMissing = !validSpacing(d.width);
  const heightMissing = !validSpacing(d.height);
  const highlight = submitted || (needed && request > 0 && d.structure === 'jersey');
  // Repair requests focus once; typing and unrelated renders must not steal focus.
  useEffect(() => {
    if (!request) return;
    const details = form.current?.closest('details');
    if (details) details.open = true;
    const target =
      d.structure !== 'jersey'
        ? structureField.current
        : widthMissing
          ? widthField.current
          : heightMissing
            ? heightField.current
            : saveButton.current;
    target?.focus();
    target?.scrollIntoView({ block: 'center' });
  }, [request]);
  const field =
    (k: keyof typeof d) =>
    (e: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
      setD({ ...d, [k]: e.target.value });
  const save = () => {
    setSubmitted(true);
    if (widthMissing || heightMissing) {
      setError('Enter a stitch width and course height from 0.01 to 100 mm.');
      (widthMissing ? widthField : heightField).current?.focus();
      return;
    }
    const width = Number(d.width) / 1000,
      height = Number(d.height) / 1000;
    const next: SwatchEntry = {
      structure: d.structure,
      stitchWidth: d.width.trim() ? width : NaN,
      courseHeight: d.height.trim() ? height : NaN,
    };
    for (const k of ['date', 'gauge', 'yarn', 'stitchLength', 'note'] as const)
      if (d[k].trim()) next[k] = d[k].trim();
    const context: NonNullable<SwatchEntry['calibration']> = {};
    const state = MEASUREMENT_STATES.find((x) => x.id === d.state);
    if (state) context.state = state.id;
    for (const { id } of CALIBRATION_FIELDS) if (d[id].trim()) context[id] = d[id].trim();
    if (Object.keys(context).length) next.calibration = context;
    const message = onSave(next);
    setError(message ?? '');
    if (!message && !entry) setD(blank);
  };
  return (
    <div ref={form} className={`swatch-form ${needed ? 'knit-required-measurement' : ''}`}>
      {needed && (
        <p id={`${id}-requirement`} className="knit-required-hint">
          Required for generation: save a single jersey measurement. Stitch width and course height
          are required; the other fields are optional.
        </p>
      )}
      <label className="select-label">
        Structure
        <select
          ref={structureField}
          aria-label="Measured structure"
          aria-describedby={needed ? `${id}-requirement` : undefined}
          value={d.structure}
          disabled={!!entry}
          onChange={field('structure')}
        >
          {STRUCTURES.filter((s) => s.id === d.structure || !taken.has(s.id)).map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <div className="boundary-counts knit-pair">
        <label>
          Stitch width (mm)
          <input
            ref={widthField}
            aria-label="Stitch width (mm)"
            aria-invalid={highlight && widthMissing ? true : undefined}
            aria-describedby={
              highlight && widthMissing
                ? `${id}-width-error`
                : needed
                  ? `${id}-requirement`
                  : undefined
            }
            inputMode="decimal"
            value={d.width}
            onChange={field('width')}
          />
          {highlight && widthMissing && (
            <span id={`${id}-width-error`} className="knit-field-error">
              Enter stitch width (0.01–100 mm).
            </span>
          )}
        </label>
        <label>
          Course height (mm)
          <input
            ref={heightField}
            aria-label="Course height (mm)"
            aria-invalid={highlight && heightMissing ? true : undefined}
            aria-describedby={
              highlight && heightMissing
                ? `${id}-height-error`
                : needed
                  ? `${id}-requirement`
                  : undefined
            }
            inputMode="decimal"
            value={d.height}
            onChange={field('height')}
          />
          {highlight && heightMissing && (
            <span id={`${id}-height-error`} className="knit-field-error">
              Enter course height (0.01–100 mm).
            </span>
          )}
        </label>
      </div>
      <div className="boundary-counts knit-pair">
        <label>
          Date
          <input aria-label="Date" value={d.date} onChange={field('date')} />
        </label>
        <label>
          Gauge
          <input aria-label="Gauge" value={d.gauge} onChange={field('gauge')} />
        </label>
        <label>
          Yarn
          <input aria-label="Yarn" value={d.yarn} onChange={field('yarn')} />
        </label>
        <label>
          Stitch length
          <input
            aria-label="Stitch length"
            value={d.stitchLength}
            onChange={field('stitchLength')}
          />
        </label>
      </div>
      <details className="swatch-calibration">
        <summary>Calibration context (optional)</summary>
        <p className="hint" id={`${id}-calibration-hint`}>
          Record the conditions in which you measured these loop dimensions. No state or machine
          setting is inferred. This context does not configure a machine or predict fabric shape.
        </p>
        <label className="select-label">
          Measurement state
          <select
            aria-label="Measurement state"
            aria-describedby={`${id}-calibration-hint`}
            value={d.state}
            onChange={field('state')}
          >
            <option value="">Unspecified</option>
            {MEASUREMENT_STATES.map((x) => (
              <option key={x.id} value={x.id}>
                {x.label}
              </option>
            ))}
          </select>
        </label>
        {CALIBRATION_FIELDS.map(({ id: key, label }) => (
          <label className="select-label" key={key}>
            {label}
            {key === 'protocol' ? '' : ' (include units where needed)'}
            {key === 'protocol' ? (
              <textarea
                rows={3}
                aria-label={label}
                value={d[key]}
                maxLength={500}
                onChange={field(key)}
              />
            ) : (
              <input aria-label={label} value={d[key]} maxLength={500} onChange={field(key)} />
            )}
          </label>
        ))}
        <p className="hint">
          Popescu (2019), §6.5, pp. 116–117 measures samples under biaxial tension for a tensioned
          target. A relaxed swatch describes a different state. Keep loads, directions, supports and
          conditioning in the test protocol; a declared locked state is not independently verified.
        </p>
      </details>
      <label className="select-label">
        Note
        <input aria-label="Note" value={d.note} onChange={field('note')} />
      </label>
      {error && (
        <p className="knit-error" role="alert">
          {error}
        </p>
      )}
      <div className="inline-actions">
        <button ref={saveButton} type="button" onClick={save}>
          {entry ? 'Save measurement' : 'Add measurement'}
        </button>
        {onRemove && (
          <button type="button" onClick={onRemove}>
            Remove
          </button>
        )}
      </div>
    </div>
  );
}

export default function KnitPanel(props: Props) {
  const { build, settings: s, swatches, graph } = props;
  const key = settingsKey(s);
  // Measurements are per structure id, whatever the key: list the structures of both yarn-guide modes.
  const STRUCTURES = [
    ...structuresForKey(BASIC, s.tiles, s.keys),
    ...structuresForKey(TWO, s.tiles, s.keys),
  ].filter((x, i, all) => all.findIndex((y) => y.id === x.id) === i);
  const nameOf = (id: string) => STRUCTURES.find((x) => x.id === id)?.name ?? id;
  const [importError, setImportError] = useState('');
  const program = build.ok ? build.program : null;
  const file = projectFilename(props.projectName);
  // A piece's files carry its lowest patch's label; stage files carry the selected patch's.
  const pieceLabel = props.patches?.layout ? patchLabel(props.patches.patch) : '';
  const shownPiece = program?.patches?.pieces[program.patches.piece];
  const stageFile = pieceLabel ? `${file}-${pieceLabel}` : file;
  const pieceFile = shownPiece ? `${file}-${patchLabel(shownPiece.index)}` : stageFile;
  const set = (change: Partial<KnitSettings>, coalesceKey?: string) =>
    props.onSettings({ ...s, ...change }, coalesceKey);
  const saveSwatch = (entry: SwatchEntry, replace: boolean): string | null => {
    try {
      const next = replace
        ? swatches.map((x) => (x.structure === entry.structure ? entry : x))
        : [...swatches, entry];
      props.onSwatches(validateSwatches(next));
      if (props.needsMeasurement && entry.structure === 'jersey') props.onMeasurementSaved();
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  };
  const selectedCell =
    props.selection?.kind === 'cell' && graph
      ? graph.cells.find((c) => c.id === props.selection!.id)
      : undefined;
  const cellIndex = selectedCell && graph ? graph.cells.indexOf(selectedCell) : -1;
  const counts = useMemo(
    () =>
      program
        ? [SOURCE.cell, SOURCE.edge, SOURCE.node, SOURCE.extraordinary].map(
            (k) => program.raster.kind.filter((x) => x === k).length
          )
        : [],
    [program?.raster]
  );
  const taken = new Set(swatches.map((x) => x.structure));

  return (
    <div className="knit-panel">
      <div className="inspector-title">
        <span className="eyebrow">Design-level knit program</span>
        <h2 id="knit-panel-title" tabIndex={-1}>
          Knit program
        </h2>
        <p className="hint">
          Knit Grammar convention for the lab software. Not machine-ready; not verified until
          knitted.
        </p>
      </div>

      {!program ? (
        <p className="knit-status" role="status">
          {!build.ok && build.reason}
        </p>
      ) : (
        <>
          <KnitAssessment program={program} outdated={props.previewOutdated} />
          <div className="knit-metrics">
            <div className="metric">
              <span>Needles</span>
              <strong>{program.w}</strong>
            </div>
            <div className="metric">
              <span>Passes</span>
              <strong>{program.h}</strong>
            </div>
            <div className="metric">
              <span>Bed transfers</span>
              <strong>{program.transfers.length}</strong>
            </div>
            <div className="metric">
              <span>Courses</span>
              <strong>{program.shape?.geometry.courses.length ?? '—'}</strong>
            </div>
          </div>
          <p className="hint">
            {program.sizeSource === 'gauge' && program.sizeGauge
              ? `Size from ${program.sizeGauge.assumed ? 'assumed = jersey' : `the ${program.sizeGauge.measuredOn} measurement`}: ${mm(program.sizeGauge.stitchWidth)} mm per needle, ${mm(program.sizeGauge.courseHeight)} mm per pass.`
              : 'Size typed; not derived from a measurement.'}{' '}
            {program.settings.mode === 'shape'
              ? `${program.shape?.needles.placements.length} surface loops; network assignments are not applied in shape mode.`
              : `Loops from cells ${counts[0]}, edges ${counts[1]}, nodes ${counts[2]}, extraordinary nodes ${counts[3]}.`}
            {program.staleNetwork && ' The network is stale; regenerate to match the settings.'}
          </p>
          <p className="knit-loop" aria-live="polite">
            {props.hover !== null
              ? loopText(program, graph, props.hover)
              : 'Point at the bitmap to trace a loop to the surface; select a cell, edge or node in 3D to see its loops.'}
          </p>

          <h3 className="knit-heading">
            {program.recipeResult?.applied
              ? 'Base structures before recipe overrides'
              : 'Structures'}
          </h3>
          <table className="knit-table">
            <tbody>
              {program.structures.map((x) => (
                <tr key={x.id}>
                  <td>{x.name}</td>
                  <td>{x.loops}</td>
                  <td className={x.gauge && !x.gauge.assumed ? '' : 'warn'}>
                    {!x.gauge ? 'not measured' : x.gauge.assumed ? 'assumed = jersey' : 'measured'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <h3 className="knit-heading">Operation warnings</h3>
          {program.findings.length === 0 && <p className="hint">No findings at these limits.</p>}
          {program.findings.map((f) => (
            <details className="diagnostic warning" key={f.id}>
              <summary>
                {f.title} <small>{f.cells.length} loops</small>
              </summary>
              <p>{f.text}</p>
              <button type="button" onClick={() => props.onMark(f.cells)}>
                Show in the program
              </button>
            </details>
          ))}
          {program.skippedTransfers.length > 0 && (
            <p className="hint">
              {program.skippedTransfers.length} bed changes were left as they are (see the report).
            </p>
          )}
          <KnitSequence
            program={program}
            file={pieceFile}
            piece={shownPiece ? shownPiece.label : null}
            onMark={props.onMark}
          />
          <details className="knit-model-notes">
            <summary>Method notes and limits ({program.issues.length})</summary>
            {program.issues.map((t) => (
              <p className="hint warn" key={t}>
                {t}
              </p>
            ))}
          </details>

          {program.shape && (
            <section aria-label="Shape report">
              <h3 className="knit-heading">Shape report</h3>
              {program.shape.closed ? (
                <>
                  <p className="hint">
                    Flat cube net: the validated cut of seven whole creases is unfolded exactly.
                    Folds between hinged faces are knitted straight through, so the knit does not
                    form the creases. Project construction.
                  </p>
                  <p className="hint">
                    {program.shape.closed.net.cols} × {program.shape.closed.net.rows} faces ·{' '}
                    {program.shape.closed.needlesPerFace} needles ×{' '}
                    {program.shape.closed.passesPerFace} passes per face ·{' '}
                    {program.shape.closed.shifts.length} one-pass shifts ·{' '}
                    {program.shape.closed.seams.length} seams with loops listed in the report.
                  </p>
                  {program.shape.closed.stops.length > 0 && (
                    <>
                      <p className="hint warn">
                        The colour key has no cast-off. Cast off these stops in the lab software, or
                        hold the loops to the end:
                      </p>
                      <ul className="hint" aria-label="Needle stops">
                        {program.shape.closed.stops.map((x) => (
                          <li key={`${x.pass}:${x.from}`}>
                            Last loops in pass {x.pass}: needles {x.from + 1}–{x.to + 1}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </>
              ) : program.shape.sphere ? (
                <>
                  {program.shape.sphere.domain ? (
                    <>
                      <p className="hint">
                        Sphere coverage: {(program.shape.sphere.domain.fraction * 360).toFixed(1)}°
                        · target pole opening diameter{' '}
                        {(program.shape.sphere.domain.openingDiameter * 1000).toFixed(2)} mm. No
                        planar caps.
                      </p>
                      <p className="hint">
                        {program.shape.sphere.needles} needles across the retained meridian ·{' '}
                        {program.shape.sphere.passes} passes · longest held loop{' '}
                        {program.shape.sphere.maxHeld} passes. Outer ring diameters (bottom/top):{' '}
                        {program.shape.sphere.domain.actualOuterRingDiameters
                          .map((x) => (x * 1000).toFixed(2))
                          .join(' / ')}{' '}
                        mm.
                      </p>
                      <p className="knit-required-hint">
                        {program.shape.sphere.domain.openingDiameter > 0
                          ? 'Polar rims remain open; no gather or finishing operation is generated.'
                          : 'Polar caps are retained; no native pole finishing is generated.'}{' '}
                        Remaining holds still require lab review; target openings are not calibrated
                        fabric dimensions.
                      </p>
                      <p className="hint">
                        {program.shape.sphere.seam.naturalBoundaries
                          ? 'Open-sector meridian edges are separate natural boundaries, not a closing seam.'
                          : 'A validated meridian seam joins the full revolution; circular rims remain unpaired.'}
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="hint">
                        Sphere opened from pole to pole: each needle knits one circle of latitude,
                        starting at the cut. Shorter circles skip out-and-back short rows spread
                        evenly around the circle. Project construction.
                      </p>
                      <p className="hint">
                        {program.shape.sphere.needles} needles pole to pole ·{' '}
                        {Math.min(...program.shape.sphere.counts)}–
                        {Math.max(...program.shape.sphere.counts)} loops per needle ·{' '}
                        {program.shape.sphere.turns} passes turn early · loops held for up to{' '}
                        {program.shape.sphere.maxHeld} passes.
                      </p>
                      <p className="hint warn">
                        Gather the pole edges closed (the colour key has no gather operation):{' '}
                        {program.shape.sphere.poles
                          .map(
                            (x) => `needle ${x.needle + 1} at the ${x.pole} pole, ${x.loops} loops`
                          )
                          .join('; ')}
                        .
                      </p>
                      <p className="hint">
                        Seam: pass 1 loops meet the last-pass loops along the cut, needle by needle;
                        loops per cut edge are listed in the report.
                      </p>
                    </>
                  )}
                </>
              ) : (
                <p className="hint">
                  Courses → loops → needle layout. Course and loop construction adapt{' '}
                  <a
                    href="https://doi.org/10.3929/ethz-b-000408640"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Mariana A. Popescu (2019), KnitCrete, §§5.2 and 6.2
                  </a>
                  . The distance field, alignment and needle operations are project adaptations;
                  this is not an exact reproduction. Numerical background:{' '}
                  <a href="https://doi.org/10.1073/pnas.090060097" target="_blank" rel="noreferrer">
                    Sethian and Vladimirsky (2000)
                  </a>
                  . This project uses iterative triangle updates, rather than their fast-marching
                  algorithm.
                </p>
              )}
              {program.rectification && (
                <p className="hint">
                  Network-only rectangular output: {program.rectification.addedCells} filled
                  reference cells; up to {program.rectification.maxAddedPasses} extra passes per
                  needle ({mm(program.rectification.maxAddedCourseLengthM)} mm of nominal
                  course-height accumulation). Shaping transfers are not applied; physical target
                  shape is not predicted.
                </p>
              )}
              <p className="hint">
                {program.shape.geometry.courses.length} reference courses ·{' '}
                {program.shape.needles.steps.filter((x) => x.role === 'turn').length} turns ·{' '}
                {program.shape.needles.steps.filter((x) => x.role.includes('increase')).length}{' '}
                increases ·{' '}
                {program.shape.needles.steps.filter((x) => x.role === 'decrease').length} decreases
                · {program.shape.needles.moves.length} moves ·{' '}
                {program.shape.needles.unresolved.length} unresolved ·{' '}
                {program.shape.needles.yarnJumps} yarn jumps.
              </p>
              <p className="hint">
                Not simulated; not verified until knitted. See Report TXT for rounding, method and
                unresolved steps.
              </p>
              {!program.shape.closed && !program.shape.sphere && (
                <div className="inline-actions">
                  <button
                    type="button"
                    onClick={() =>
                      download(
                        referencesBibtex(['popescu2019knitcrete', 'sethian2000eikonal']),
                        'knit-shaping.bib',
                        'application/x-bibtex'
                      )
                    }
                  >
                    Citation BibTeX
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      download(
                        JSON.stringify(
                          referencesCSL(['popescu2019knitcrete', 'sethian2000eikonal']),
                          null,
                          2
                        ),
                        'knit-shaping-citation.json',
                        'application/json'
                      )
                    }
                  >
                    Citation CSL JSON
                  </button>
                </div>
              )}
            </section>
          )}
          <h3 className="knit-heading">Export</h3>
          {program.exportBlockers.length > 0 && (
            <div role="status" className="knit-export-blockers">
              <p>Operation exports blocked:</p>
              <ul>
                {program.exportBlockers.slice(0, 200).map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
              {program.exportBlockers.length > 200 && (
                <p>{program.exportBlockers.length - 200} further issues; see the report summary.</p>
              )}
              <p>Preview and report remain available.</p>
            </div>
          )}
          <div className="export-grid">
            <button
              type="button"
              disabled={program.exportBlockers.length > 0}
              onClick={() =>
                download(bmpBytes(program).slice().buffer, `${pieceFile}-knit.bmp`, 'image/bmp')
              }
            >
              Bitmap BMP
            </button>
            <button
              type="button"
              disabled={program.exportBlockers.length > 0}
              onClick={() =>
                download(
                  grammarJson({
                    ...program,
                    name: props.projectName,
                    note: `Knit program from the Knitting Topology project "${props.projectName}". Design-level; not verified until knitted.`,
                  }),
                  `${pieceFile}-knit-grammar.json`,
                  'application/json'
                )
              }
            >
              Knit Grammar JSON
            </button>
            <button
              type="button"
              onClick={() =>
                download(
                  knitReport(
                    program,
                    props.projectName,
                    props.surfaceSize,
                    props.zones?.zones.length && props.zoneMarks
                      ? { zones: props.zones.zones, marks: props.zoneMarks }
                      : undefined
                  ),
                  `${pieceFile}-knit-report.txt`,
                  'text/plain'
                )
              }
            >
              Report TXT
            </button>
            {program.shape && (
              <button
                type="button"
                onClick={() => {
                  const mesh = props.surface.kind === 'mesh' ? props.surface.mesh : undefined;
                  download(
                    knitMeshObj(knitMesh(program.shape!), {
                      application: `Knitting Topology v${SOFTWARE_CITATION.version}`,
                      title: `${props.projectName}${shownPiece ? `, patch ${shownPiece.label}` : ''}`,
                      ...(mesh ? { source: { ...mesh.source } } : {}),
                    }),
                    `${pieceFile}-knit-mesh.obj`,
                    'model/obj'
                  );
                }}
              >
                Knit mesh OBJ
              </button>
            )}
          </div>
        </>
      )}

      {props.zones && (
        <KnitZones
          state={props.zones}
          program={program}
          marks={props.zoneMarks ?? null}
          surface={props.surface}
          file={pieceFile}
          piece={shownPiece ? shownPiece.label : null}
          outdated={props.previewOutdated}
        />
      )}

      <KnitRecipes
        settings={s}
        surface={props.surface}
        program={program}
        outdated={props.previewOutdated}
        onSettings={props.onSettings}
        onMark={props.onMark}
        onSelectZone={props.zones?.select}
      />
      <KnitLayers
        settings={s}
        surface={props.surface}
        patched={!!props.patches?.layout}
        program={program}
        file={pieceFile}
        outdated={props.previewOutdated}
        hover={props.hover}
        onSettings={props.onSettings}
        onMark={props.onMark}
      />

      {props.patches && (
        <KnitPatches
          state={props.patches}
          build={props.patchBuild}
          surface={props.surface}
          file={file}
          outdated={props.previewOutdated}
        />
      )}

      <KnitGraphStages
        surface={props.surface}
        settings={s}
        swatches={swatches}
        program={program}
        file={stageFile}
        onSettings={(next) => props.onSettings(next)}
        edit={props.graphEdit}
        window={props.window}
        label={pieceLabel || undefined}
        joined={(shownPiece?.patches.length ?? 0) > 1}
      />

      {selectedCell && s.mode !== 'shape' && (
        <>
          <h3 className="knit-heading">Selected cell {selectedCell.id}</h3>
          <label className="select-label">
            Structure for this cell
            <select
              aria-label="Structure for the selected cell"
              value={s.cells.overrides[selectedCell.id] ?? ''}
              onChange={(e) => {
                const overrides = { ...s.cells.overrides };
                if (e.target.value) overrides[selectedCell.id] = e.target.value;
                else delete overrides[selectedCell.id];
                set({ cells: { ...s.cells, overrides } });
              }}
            >
              <option value="">
                From the rule (
                {program && cellIndex >= 0
                  ? nameOf(program.raster.cellStructure[cellIndex]!)
                  : 'fill'}
                )
              </option>
              {STRUCTURES.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {Object.keys(s.cells.overrides).length > 0 && (
        <div className="inline-actions">
          <button type="button" onClick={() => set({ cells: { ...s.cells, overrides: {} } })}>
            Clear {Object.keys(s.cells.overrides).length} cell overrides
          </button>
        </div>
      )}

      <KeyEditor settings={s} onChange={props.onSettings} />
      <TileEditor key={key.id} settings={s} swatches={swatches} onChange={props.onSettings} />
      <KnitWorkflowLesson />
      <h3 className="knit-heading">
        Measurement table{' '}
        {props.needsMeasurement && <span className="knit-required-label">Required</span>}
      </h3>
      <p className="hint">
        From your swatches; values are never filled in for you. Unmeasured structures use the jersey
        values and are flagged.
      </p>
      {swatches.map((x) => (
        <details className="swatch-entry" key={x.structure}>
          <summary>
            {nameOf(x.structure)} · {mm(x.stitchWidth)} × {mm(x.courseHeight)} mm ·{' '}
            {measurementStateLabel(x.calibration)}
          </summary>
          <SwatchForm
            key={JSON.stringify(x)}
            structures={STRUCTURES}
            entry={x}
            taken={taken}
            onSave={(e) => saveSwatch(e, true)}
            onRemove={() => props.onSwatches(swatches.filter((y) => y.structure !== x.structure))}
          />
        </details>
      ))}
      {taken.size < STRUCTURES.length && (
        <details
          className={`swatch-entry ${props.needsMeasurement ? 'knit-required-control' : ''}`}
          open={swatches.length === 0 || (props.needsMeasurement && props.measurementRequest > 0)}
        >
          <summary>Add a measurement</summary>
          <SwatchForm
            structures={STRUCTURES}
            key={swatches.length}
            entry={null}
            needed={props.needsMeasurement}
            request={props.needsMeasurement ? props.measurementRequest : 0}
            taken={taken}
            onSave={(e) => saveSwatch(e, false)}
          />
        </details>
      )}
      <div className="inline-actions">
        <button
          type="button"
          disabled={!swatches.length}
          onClick={() =>
            download(swatchFileText(swatches), `${file}-swatches.json`, 'application/json')
          }
        >
          Save table
        </button>
        <label className="file-button">
          Load table
          <input
            type="file"
            accept=".json,application/json"
            aria-label="Load measurement table"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (!f) return;
              try {
                props.onSwatches(parseSwatchFile(await f.text()));
                setImportError('');
              } catch (error) {
                setImportError((error as Error).message);
              }
            }}
          />
        </label>
      </div>
      {importError && (
        <p className="knit-error" role="alert">
          {importError}
        </p>
      )}

      <h3 className="knit-heading">Lab rules · to confirm with the lab</h3>
      <p className="hint">
        Turns: no wrap or tuck is added at short-row turns (to confirm with the lab).
      </p>
      <label className="select-label">
        New loop on an opened needle (to confirm)
        <select
          aria-label="New loop operation"
          value={s.newLoop ?? 'knit'}
          onChange={(e) => set({ newLoop: e.target.value as KnitSettings['newLoop'] })}
        >
          <option value="knit">Knit first</option>
          <option value="tuck">Tuck first</option>
        </select>
      </label>
      <label className="select-label">
        First pass
        <select
          aria-label="First pass direction"
          value={s.lab.firstPass}
          onChange={(e) =>
            set({
              lab: { ...s.lab, firstPass: e.target.value as KnitSettings['lab']['firstPass'] },
            })
          }
        >
          <option value="left-to-right">Left to right</option>
          <option value="right-to-left">Right to left</option>
        </select>
      </label>
      <label className="select-label">
        Transfer timing (recorded; does not change the bitmap)
        <select
          aria-label="Transfer timing"
          value={s.lab.transferTiming}
          onChange={(e) =>
            set({
              lab: {
                ...s.lab,
                transferTiming: e.target.value as KnitSettings['lab']['transferTiming'],
              },
            })
          }
        >
          <option value="after-row">After the row</option>
          <option value="per-needle">Right after each needle</option>
        </select>
      </label>
      <label className="select-label">
        Yarn guide travel (recorded; does not change the bitmap)
        <select
          aria-label="Yarn guide travel"
          value={s.lab.travel}
          onChange={(e) =>
            set({ lab: { ...s.lab, travel: e.target.value as KnitSettings['lab']['travel'] } })
          }
        >
          <option value="same-stroke">Same stroke</option>
          <option value="two-strokes">Two strokes</option>
        </select>
      </label>
      <div className="boundary-counts">
        {(['float', 'held', 'tucks'] as const).map((k) => (
          <label key={k}>
            {k === 'float' ? 'Float limit' : k === 'held' ? 'Held limit' : 'Tuck limit'}
            <input
              type="number"
              aria-label={`${k} check limit`}
              min={0}
              max={600}
              step={1}
              value={s.limits[k]}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (Number.isInteger(n) && n >= 0 && n <= 600)
                  set({ limits: { ...s.limits, [k]: n } }, `knit-limit-${k}`);
              }}
            />
          </label>
        ))}
      </div>
      <p className="hint">{key.credit ?? BASIC.credit}</p>
    </div>
  );
}
