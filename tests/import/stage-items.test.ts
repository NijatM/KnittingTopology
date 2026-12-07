import { describe, expect, it } from 'vitest';
import type { MeshStage } from '../../src/core/types';
import { chooseItem, nextStep, stageItems } from '../../src/import/stage-items';
import type { StageSummary } from '../../src/mesh/stages';

// Synthetic stage records and summaries; no measured data.
const stage = (kind: MeshStage['kind'], params: MeshStage['params'] = {}): MeshStage => ({
  kind,
  enabled: true,
  params,
  methodVersion: 'test/v1',
});
const summary = (kind: MeshStage['kind'], extra: Partial<StageSummary>): StageSummary => ({
  kind,
  inputVertices: 0,
  inputTriangles: 0,
  outputVertices: 0,
  outputTriangles: 0,
  measures: [],
  notes: [],
  ...extra,
});
const hole = (suggested: boolean, status: 'filled' | 'kept') => ({
  vertices: 6,
  perimeterM: 0.012,
  diameterM: 0.004,
  diameterIsBound: false,
  center: [1, 2, 3] as [number, number, number],
  suggested,
  fill: suggested,
  status,
});

describe('mesh-stage fix items', () => {
  const stages = [
    stage('nonmanifold'),
    stage('components', { minAreaPercent: 1 }),
    stage('selfintersect', { marginRings: 1, skipRegions: [1] }),
    stage('holes', { multiplier: 3, fill: [], keep: [0] }),
  ];
  const summaries = [
    summary('nonmanifold', {
      spots: [
        { edges: 1, vertices: 2, center: [0, 0, 0], status: 'cut' },
        { edges: 0, vertices: 1, center: [5, 0, 0], status: 'cut' },
      ],
    }),
    summary('components', {
      pieces: [
        {
          triangles: 300,
          areaM2: 0.99,
          center: [0, 0, 0],
          largest: true,
          small: false,
          status: 'kept',
        },
        {
          triangles: 1,
          areaM2: 0.01,
          center: [9, 0, 0],
          largest: false,
          small: true,
          status: 'removed',
        },
      ],
    }),
    summary('selfintersect', {
      regions: [
        { triangles: 12, center: [0, 1, 0], status: 'repaired' },
        { triangles: 1, center: [0, 2, 0], status: 'skipped' },
      ],
    }),
    summary('holes', { holes: [hole(true, 'kept'), hole(false, 'kept')] }),
  ];
  it('lists every item except the largest piece, with facts, outcome and choice', () => {
    const items = stageItems(stages, summaries);
    expect(items.map((i) => `${i.kind} ${i.index} ${i.fix} ${i.outcome}`)).toEqual([
      'spot 0 true cut',
      'spot 1 true cut',
      'piece 1 true removed',
      'region 0 true repaired',
      'region 1 false left unchanged',
      'hole 0 false kept open',
      'hole 1 false kept open',
    ]);
    expect(items[0].facts).toBe('1 edge with more than two triangles, 2 non-manifold vertices');
    expect(items[1].facts).toBe('1 non-manifold vertex');
    expect(items[2].facts).toBe('1 triangle, 1 % of the area · removal suggested');
    expect(items[3].facts).toBe('12 triangles');
    expect(items[5].facts).toBe('6 vertices, diameter 4 mm, perimeter 12 mm · fill suggested');
    expect(items[2].center).toEqual([9, 0, 0]);
    // Disabled stages and stages without a run have no items.
    expect(stageItems([{ ...stages[0], enabled: false }], summaries)).toEqual([]);
    expect(stageItems(stages, undefined)).toEqual([]);
  });
  it('records each choice in the stage parameters, other choices kept', () => {
    const params = (next: MeshStage[], kind: MeshStage['kind']) =>
      next.find((s) => s.kind === kind)!.params;
    expect(
      params(chooseItem(stages, { stage: 'holes', kind: 'hole', index: 0 }, true), 'holes')
    ).toEqual({ multiplier: 3, fill: [0], keep: [] });
    expect(
      params(chooseItem(stages, { stage: 'holes', kind: 'hole', index: 1 }, false), 'holes')
    ).toEqual({ multiplier: 3, fill: [], keep: [0, 1] });
    expect(
      params(
        chooseItem(stages, { stage: 'selfintersect', kind: 'region', index: 1 }, true),
        'selfintersect'
      )
    ).toEqual({ marginRings: 1, skipRegions: [] });
    expect(
      params(
        chooseItem(stages, { stage: 'components', kind: 'piece', index: 1 }, false),
        'components'
      )
    ).toEqual({ minAreaPercent: 1, remove: [], keep: [1] });
    expect(
      params(
        chooseItem(stages, { stage: 'nonmanifold', kind: 'spot', index: 1 }, false),
        'nonmanifold'
      )
    ).toEqual({ leave: [1] });
    const order = chooseItem(stages, { stage: 'nonmanifold', kind: 'spot', index: 0 }, false);
    expect(order.map((s) => s.kind)).toEqual(stages.map((s) => s.kind));
    // The new choice shows at once, before the re-run.
    expect(stageItems(order, summaries)[0].fix).toBe(false);
  });
  it('suggests one next step from the recipe state', () => {
    const chart = stage('chart');
    expect(nextStep({ stages: [], stale: false, mapped: false })).toMatch(
      /Add recommended repairs/
    );
    expect(nextStep({ stages, stale: true, mapped: false })).toBe('');
    expect(nextStep({ stages, stale: false, mapped: false })).toMatch(/set the knit scale/);
    expect(nextStep({ stages, stale: false, knitScaleM: 0.005, mapped: false })).toBe(
      'Next step: add Knit-scale cleanup, Isotropic remesh and Rectangular chart with Add stage, then Run stages.'
    );
    expect(
      nextStep({ stages: [...stages, chart], stale: false, knitScaleM: 0.005, mapped: false })
    ).toMatch(/chart check did not accept/);
    expect(
      nextStep({
        stages: [...stages, { ...chart, enabled: false }],
        stale: false,
        knitScaleM: 0.005,
        mapped: false,
      })
    ).toMatch(/enable Rectangular chart/);
    expect(nextStep({ stages: [...stages, chart], stale: false, mapped: true })).toMatch(
      /Generate network, then open the Knit tab/
    );
  });
});
