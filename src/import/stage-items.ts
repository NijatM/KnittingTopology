import type { MeshStage, MeshStageKind, Vec3 } from '../core/types';
import { withStage, type StageSummary } from '../mesh/stages';

/** A repair item found by a stage's last run, with its per-item fix choice. */
export type StageItemKind = 'hole' | 'region' | 'piece' | 'spot';
export interface StageItem {
  stage: MeshStageKind;
  kind: StageItemKind;
  /** Number in the stage's input order (0-based). */
  index: number;
  /** World meters (source placement). */
  center: Vec3;
  /** Measured facts, without the outcome. */
  facts: string;
  /** Outcome of the last run. */
  outcome: string;
  /** The fix is chosen (fill, repair, remove, cut). */
  fix: boolean;
}

export const ITEM_TEXT: Record<
  StageItemKind,
  { noun: string; plural: string; fix: string; leave: string; color: string }
> = {
  hole: { noun: 'Hole', plural: 'Holes', fix: 'Fill', leave: 'Keep open', color: '#5cc8ff' },
  region: {
    noun: 'Crossing region',
    plural: 'Crossing regions',
    fix: 'Repair',
    leave: 'Leave unchanged',
    color: '#ffd84d',
  },
  piece: {
    noun: 'Small piece',
    plural: 'Small pieces',
    fix: 'Remove',
    leave: 'Keep',
    color: '#f2f2f2',
  },
  spot: {
    noun: 'Non-manifold spot',
    plural: 'Non-manifold spots',
    fix: 'Cut',
    leave: 'Leave unchanged',
    color: '#ff5c5c',
  },
};

const HOLE_OUTCOME: Record<string, string> = {
  filled: 'filled',
  kept: 'kept open',
  'too-long': 'not filled: longer than the filler limit',
  'not-simple': 'not filled: the loop touches itself or another loop',
  intersecting: 'not filled: the patch would cross the surface',
};
const REGION_OUTCOME: Record<string, string> = {
  repaired: 'repaired',
  skipped: 'left unchanged',
  reverted: 'restored: the patch still intersected',
  unfilled: 'restored: the hole could not be filled',
};
const millimeters = (meters: number) =>
  `${(meters * 1000).toLocaleString('en-US', { maximumSignificantDigits: 4 })} mm`;
const count = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;
const list = (params: MeshStage['params'], key: string) =>
  (params[key] as number[] | undefined) ?? [];

/**
 * Items of the last run for the recipe's enabled stages. The largest piece is not an item: the
 * components stage always keeps it.
 */
export function stageItems(
  stages: readonly MeshStage[],
  summaries: readonly StageSummary[] | undefined
): StageItem[] {
  const items: StageItem[] = [];
  for (const stage of stages) {
    if (!stage.enabled) continue;
    const run = summaries?.find((s) => s.kind === stage.kind);
    if (!run) continue;
    const p = stage.params,
      base = { stage: stage.kind };
    run.regions?.forEach((region, index) =>
      items.push({
        ...base,
        kind: 'region',
        index,
        center: region.center,
        facts: plural(region.triangles, 'triangle', 'triangles'),
        outcome: REGION_OUTCOME[region.status],
        fix: !list(p, 'skipRegions').includes(index),
      })
    );
    run.holes?.forEach((hole, index) => {
      const keep = list(p, 'keep').includes(index);
      items.push({
        ...base,
        kind: 'hole',
        index,
        center: hole.center,
        facts: `${plural(hole.vertices, 'vertex', 'vertices')}, diameter ${hole.diameterIsBound ? '≤ ' : ''}${millimeters(hole.diameterM)}, perimeter ${millimeters(hole.perimeterM)}${hole.suggested ? ' · fill suggested' : ''}`,
        outcome: HOLE_OUTCOME[hole.status],
        fix: !keep && (list(p, 'fill').includes(index) || hole.suggested),
      });
    });
    if (run.pieces) {
      const total = run.pieces.reduce((s, piece) => s + piece.areaM2, 0) || 1;
      run.pieces.forEach((piece, index) => {
        if (piece.largest) return;
        const keep = list(p, 'keep').includes(index);
        items.push({
          ...base,
          kind: 'piece',
          index,
          center: piece.center,
          facts: `${plural(piece.triangles, 'triangle', 'triangles')}, ${((piece.areaM2 / total) * 100).toLocaleString('en-US', { maximumSignificantDigits: 3 })} % of the area${piece.small ? ' · removal suggested' : ''}`,
          outcome: piece.status,
          fix: !keep && (list(p, 'remove').includes(index) || piece.small),
        });
      });
    }
    run.spots?.forEach((spot, index) =>
      items.push({
        ...base,
        kind: 'spot',
        index,
        center: spot.center,
        facts: `${spot.edges ? `${plural(spot.edges, 'edge', 'edges')} with more than two triangles, ` : ''}${plural(spot.vertices, 'non-manifold vertex', 'non-manifold vertices')}`,
        outcome: spot.status === 'cut' ? 'cut' : 'left unchanged',
        fix: !list(p, 'leave').includes(index),
      })
    );
  }
  return items;
}

/** The recipe with one item's fix chosen (`fix`) or declined; other choices are kept. */
export function chooseItem(
  stages: readonly MeshStage[],
  item: Pick<StageItem, 'stage' | 'kind' | 'index'>,
  fix: boolean
): MeshStage[] {
  const stage = stages.find((s) => s.kind === item.stage);
  if (!stage) return [...stages];
  const i = item.index,
    without = (key: string) => list(stage.params, key).filter((x) => x !== i),
    add = (key: string) => [...without(key), i].sort((a, b) => a - b),
    // Overrides as a pair: the chosen list gains the item, the other loses it.
    pair = (yes: string, no: string) =>
      fix ? { [yes]: add(yes), [no]: without(no) } : { [yes]: without(yes), [no]: add(no) };
  const change =
    item.kind === 'hole'
      ? pair('fill', 'keep')
      : item.kind === 'piece'
        ? pair('remove', 'keep')
        : item.kind === 'region'
          ? { skipRegions: fix ? without('skipRegions') : add('skipRegions') }
          : { leave: fix ? without('leave') : add('leave') };
  return withStage(stages, { ...stage, params: { ...stage.params, ...change } });
}

/** Stage summaries of the last run, per produced mesh (session only; projects never carry them). */
export const lastRunSummaries = new WeakMap<object, StageSummary[]>();

const NEXT_STAGES: readonly { kind: MeshStageKind; label: string }[] = [
  { kind: 'cleanup', label: 'Knit-scale cleanup' },
  { kind: 'remesh', label: 'Isotropic remesh' },
  { kind: 'chart', label: 'Rectangular chart' },
];
const joined = (words: string[]) =>
  words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

/** One state-dependent suggestion for the next action on the mesh stages panel ('' when none). */
export function nextStep(state: {
  stages: readonly MeshStage[];
  stale: boolean;
  knitScaleM?: number;
  mapped: boolean;
}): string {
  if (state.stale) return '';
  if (state.mapped)
    return 'Next step: the chart is accepted. Press Generate network, then open the Knit tab.';
  if (!state.stages.length) return 'Next step: Add recommended repairs, then Run stages.';
  const chart = state.stages.find((s) => s.kind === 'chart');
  if (state.knitScaleM === undefined)
    return 'Next step: set the knit scale (about one loop) so that hole filling, cleanup and remeshing work at knit size.';
  if (chart && !chart.enabled) return 'Next step: enable Rectangular chart, then Run stages.';
  if (chart)
    return 'Next step: the chart check did not accept this chart; its reason is shown in the inspector.';
  const missing = NEXT_STAGES.filter((n) => !state.stages.some((s) => s.kind === n.kind)).map(
    (n) => n.label
  );
  return `Next step: add ${joined(missing)} with Add stage, then Run stages.`;
}
