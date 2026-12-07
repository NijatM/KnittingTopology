import { expect, test, type Download, type Page } from '@playwright/test';

// Synthetic inputs only; nothing here is a measured or scanned mesh.
async function ready(page: Page) {
  await page.goto('./');
  await expect(page.locator('.canvas-heading')).toContainText('Connected geometric network');
  await expect(page.locator('.progress-panel')).toHaveCount(0);
  await page.locator('.surface-import > summary').click();
}
async function importFile(page: Page, file: string, unit = 'mm') {
  await page
    .getByLabel('Import surface file', { exact: true })
    .setInputFiles(`tests/fixtures/import/${file}`);
  await page.getByLabel('Source units', { exact: true }).selectOption(unit);
  await page.getByRole('button', { name: `Import as ${unit}`, exact: true }).click();
}
/**
 * Builds a synthetic file in the page and selects it in the import input:
 * - 'sphere': OBJ UV sphere of radius 40 mm centred at (500, 0, 0) mm, rings × segments faces;
 * - 'sheet': binary STL of 2·n² triangles on a gently curved n × n sheet.
 */
async function importGenerated(
  page: Page,
  spec: { kind: 'sphere'; rings: number; segments: number } | { kind: 'sheet'; n: number },
  unit = 'mm'
) {
  await page.getByLabel('Import surface file', { exact: true }).evaluate((input, spec) => {
    let file: File;
    if (spec.kind === 'sphere') {
      const { rings, segments } = spec,
        lines = ['v 500 0 40'];
      for (let r = 1; r < rings; r++)
        for (let s = 0; s < segments; s++) {
          const t = (r / rings) * Math.PI,
            p = (s / segments) * 2 * Math.PI;
          lines.push(
            `v ${40 * Math.sin(t) * Math.cos(p) + 500} ${40 * Math.sin(t) * Math.sin(p)} ${40 * Math.cos(t)}`
          );
        }
      lines.push('v 500 0 -40');
      const at = (r: number, s: number) => 2 + (r - 1) * segments + (s % segments),
        south = 2 + (rings - 1) * segments;
      for (let s = 0; s < segments; s++) lines.push(`f 1 ${at(1, s)} ${at(1, s + 1)}`);
      for (let r = 1; r < rings - 1; r++)
        for (let s = 0; s < segments; s++)
          lines.push(`f ${at(r, s)} ${at(r + 1, s)} ${at(r + 1, s + 1)} ${at(r, s + 1)}`);
      for (let s = 0; s < segments; s++)
        lines.push(`f ${south} ${at(rings - 1, s + 1)} ${at(rings - 1, s)}`);
      file = new File([lines.join('\n')], 'sphere.obj');
    } else {
      const { n } = spec,
        triangles = 2 * n * n,
        view = new DataView(new ArrayBuffer(84 + triangles * 50));
      view.setUint32(80, triangles, true);
      let o = 84;
      const z = (i: number, j: number) => Math.sin(i / n) * Math.cos(j / n) * 5;
      const put = (points: number[][]) => {
        o += 12;
        for (const point of points)
          for (const value of point) {
            view.setFloat32(o, value, true);
            o += 4;
          }
        o += 2;
      };
      for (let j = 0; j < n; j++)
        for (let i = 0; i < n; i++) {
          const a = [i, j, z(i, j)],
            b = [i + 1, j, z(i + 1, j)],
            c = [i + 1, j + 1, z(i + 1, j + 1)],
            d = [i, j + 1, z(i, j + 1)];
          put([a, b, c]);
          put([a, c, d]);
        }
      file = new File([view.buffer], 'sheet.stl');
    }
    const transfer = new DataTransfer();
    transfer.items.add(file);
    (input as HTMLInputElement).files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, spec);
  await page.getByLabel('Source units', { exact: true }).selectOption(unit);
  await page.getByRole('button', { name: `Import as ${unit}`, exact: true }).click();
}
async function importText(page: Page, name: string, contents: string, unit = 'mm') {
  await page.getByLabel('Import surface file', { exact: true }).evaluate(
    (input, [fileName, body]) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([body], fileName));
      (input as HTMLInputElement).files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    },
    [name, contents]
  );
  await page.getByLabel('Source units', { exact: true }).selectOption(unit);
  await page.getByRole('button', { name: `Import as ${unit}`, exact: true }).click();
}
/** Synthetic OBJ: grid sheets of n × n quads (10 mm cells) at the given heights. */
function sheetsObj(n: number, heights: number[], edit?: (lines: string[]) => void): string {
  const lines: string[] = [],
    faces: string[] = [];
  for (const z of heights) {
    const base = lines.length;
    for (let j = 0; j <= n; j++)
      for (let i = 0; i <= n; i++) lines.push(`v ${i * 10} ${j * 10} ${z}`);
    for (let j = 0; j < n; j++)
      for (let i = 0; i < n; i++) {
        const a = base + j * (n + 1) + i + 1;
        faces.push(`f ${a} ${a + 1} ${a + n + 2}`, `f ${a} ${a + n + 2} ${a + n + 1}`);
      }
  }
  edit?.(lines);
  return [...lines, ...faces].join('\n');
}
async function text(download: Download): Promise<string> {
  const stream = await download.createReadStream();
  if (!stream) throw new Error('Download stream unavailable');
  const decoder = new TextDecoder();
  let result = '';
  for await (const chunk of stream)
    result += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
  return result + decoder.decode();
}

test('tolerant OBJ import shows the counted import log and defect overlays', async ({ page }) => {
  await ready(page);
  await importFile(page, 'tolerant.obj');
  await expect(page.getByTestId('mesh-inspector')).toBeVisible();
  const log = page.getByTestId('import-log');
  await expect(log).toContainText('OBJ per-vertex colours ignored: 2');
  await expect(log).toContainText('Unsupported OBJ statements ignored');
  await expect(log).toContainText(
    'Faces with invalid or out-of-range vertex references dropped: 1'
  );
  await expect(log).toContainText('fallback ear clipping or fan: 2');
  const layers = page.getByTestId('defect-layers');
  await expect(layers.getByLabel(/Non-manifold edges/)).toBeDisabled();
  await layers.getByLabel(/Boundary edges/).check();
  await expect(layers.getByLabel(/Boundary edges/)).toBeChecked();
  await expect(page.getByTestId('mesh-stages')).toBeVisible();
});

test('PLY import retains declared vertex indices', async ({ page }) => {
  await ready(page);
  await importFile(page, 'square.ply');
  const inspector = page.getByTestId('mesh-inspector');
  await expect(inspector).toContainText('Declared PLY vertex indices');
  await expect(page.getByTestId('import-log')).toContainText(
    'PLY properties other than x, y, z and face indices ignored: 1'
  );
});

test('a reduce stage runs from the root, records measured deviation, exports and undoes', async ({
  page,
}) => {
  await ready(page);
  await importGenerated(page, { kind: 'sphere', rings: 30, segments: 60 });
  const stages = page.getByTestId('mesh-stages');
  await expect(stages).toContainText('0 · Root');
  await expect(page.getByTestId('stage-state')).toContainText('No processing stages');
  await stages.getByLabel('Stage to add').selectOption({ label: 'Reduce' });
  await stages.getByRole('button', { name: 'Add stage' }).click();
  await stages.getByLabel('Target triangles').fill('600');
  await expect(page.getByTestId('stage-state')).toContainText('stale');
  await stages.getByRole('button', { name: 'Run stages' }).click();
  await expect(page.getByTestId('stage-state')).toContainText('recorded result', {
    timeout: 30_000,
  });
  await expect(stages.locator('.stage-summary')).toContainText('Measured maximum deviation');
  await expect(stages.locator('.stage-summary')).toContainText(/→ (5\d\d|600) triangles/);
  const download = page.waitForEvent('download');
  await page
    .getByRole('group', { name: 'Export stage 1' })
    .getByRole('button', { name: 'OBJ' })
    .click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('sphere-stage-1.obj');
  const exported = await text(file);
  expect(exported.split('\n')[0]).toMatch(
    /^# Knitting Topology mesh stage export \(Knitting Topology v[\d.]+\)$/
  );
  expect(exported).toContain('# Units: mm; coordinates restored to the source placement');
  expect(exported).toMatch(/^v 5\d\d(\.\d+)? /m);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('stage-state')).toContainText('stale');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.getByTestId('stage-state')).toContainText('recorded result');
  // The processed project survives local persistence; session-only summaries do not.
  await expect(page.getByTitle('Saved locally', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('stage-state')).toContainText('recorded result');
  await expect(page.getByTestId('mesh-stages').locator('.stage-summary')).toHaveCount(0);
});

test('an over-limit binary STL is reduced to working size before stage 0', async ({ page }) => {
  test.setTimeout(180_000);
  await ready(page);
  // 2 × 320² = 204,800 triangles: above the 200,000 working limit.
  await importGenerated(page, { kind: 'sheet', n: 320 });
  const panel = page.getByTestId('import-reduce');
  await expect(panel).toContainText('204,800 triangles', { timeout: 60_000 });
  await panel.getByLabel('Reduction target triangles').fill('20000');
  await panel.getByRole('button', { name: 'Reduce and import as mm' }).click();
  await expect(page.getByTestId('raw-source')).toContainText('Reduced from 204,800 raw triangles', {
    timeout: 120_000,
  });
  await expect(page.getByTestId('raw-source')).toContainText('Measured raw-vertex distance');
  await expect(page.getByTestId('mesh-stages')).toContainText('20,000 triangles');
});

test('recommended repairs weld a duplicated seam and report each stage', async ({ page }) => {
  await ready(page);
  // Two 4 × 4 sheets side by side whose seam vertices are duplicated; synthetic.
  const left = sheetsObj(4, [0]),
    right = sheetsObj(4, [0])
      .split('\n')
      .map((line) =>
        line.startsWith('v ')
          ? line.replace(/^v (\S+)/, (_, x) => `v ${Number(x) + 40}`)
          : line.replace(/\d+/g, (d) => String(Number(d) + 25))
      )
      .join('\n');
  await importText(page, 'seam.obj', `${left}\n${right}`);
  await expect(page.getByTestId('mesh-inspector')).toBeVisible();
  const stages = page.getByTestId('mesh-stages');
  await stages.getByRole('button', { name: 'Add recommended repairs' }).click();
  await expect(stages.locator('.stage-list > li')).toHaveCount(8);
  await expect(stages.getByLabel('Weld tolerance (mm)')).toHaveValue('0.0008');
  await stages.getByRole('button', { name: 'Run stages' }).click();
  await expect(page.getByTestId('stage-state')).toContainText('recorded result', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('stage-weld')).toContainText('Vertices merged: 5 vertices');
  await expect(page.getByTestId('stage-orient')).toContainText('Triangles flipped: 0 triangles');
  await expect(page.getByTestId('stage-selfintersect')).toContainText(
    'Intersecting pairs before: 0 pairs'
  );
  await expect(page.getByRole('button', { name: 'Add recommended repairs' })).toHaveCount(0);
});

test('self-intersection regions are listed and leaving one re-runs at once', async ({ page }) => {
  await ready(page);
  // Two parallel 10 × 10 sheets 10 mm apart; the top centre vertex dips through the bottom.
  const obj = sheetsObj(10, [0, 10], (lines) => {
    const centre = 121 + 5 * 11 + 5;
    lines[centre] = 'v 50 50 -5';
  });
  await importText(page, 'spike.obj', obj);
  await expect(page.getByTestId('mesh-inspector')).toBeVisible();
  await page
    .getByTestId('defect-layers')
    .getByLabel(/Self-intersecting triangles/)
    .check();
  const stages = page.getByTestId('mesh-stages');
  await stages.getByLabel('Stage to add').selectOption({ label: 'Repair self-intersections' });
  await stages.getByRole('button', { name: 'Add stage' }).click();
  await stages.getByRole('button', { name: 'Run stages' }).click();
  await expect(page.getByTestId('stage-state')).toContainText('recorded result', {
    timeout: 30_000,
  });
  const regions = page.getByTestId('regions-selfintersect');
  await expect(regions.locator('li')).toHaveCount(2);
  await expect(regions).toContainText('repaired');
  await expect(page.getByTestId('stage-selfintersect')).toContainText(
    'Intersecting pairs after: 0 pairs'
  );
  await regions.getByRole('button', { name: 'Show region 2' }).click();
  // A per-item choice runs the stages again without Run stages.
  await regions.getByLabel('Repair region 1').uncheck();
  await expect(regions).toContainText('left unchanged', { timeout: 30_000 });
  await expect(page.getByTestId('stage-state')).toContainText('recorded result');
});

test('holes are classified by the knit scale, listed and can be kept open', async ({ page }) => {
  await ready(page);
  // A 100 mm sheet with one 10 mm cell removed (synthetic).
  const obj = sheetsObj(10, [0])
    .split('\n')
    .filter((line) => line !== 'f 49 50 61' && line !== 'f 49 61 60')
    .join('\n');
  await importText(page, 'holed.obj', obj);
  const stages = page.getByTestId('mesh-stages');
  await expect(stages.getByRole('button', { name: 'Use swatch' })).toBeDisabled();
  await stages.getByLabel('Knit scale (mm)').fill('10');
  await stages.getByLabel('Stage to add').selectOption({ label: 'Fill holes' });
  await stages.getByRole('button', { name: 'Add stage' }).click();
  await stages.getByRole('button', { name: 'Run stages' }).click();
  await expect(page.getByTestId('stage-state')).toContainText('recorded result', {
    timeout: 30_000,
  });
  const holes = page.getByTestId('holes-holes');
  await expect(holes.locator('li')).toHaveCount(2);
  await expect(holes).toContainText('fill suggested · filled');
  await expect(page.getByTestId('stage-holes')).toContainText('Holes filled: 1 loops');
  await holes.getByRole('checkbox', { checked: true }).uncheck();
  await expect(page.getByTestId('stage-holes')).toContainText('Holes filled: 0 loops', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('stage-state')).toContainText('recorded result');
  // Clearing the knit scale changes the recipe of a gauge-dependent stage.
  await stages.getByLabel('Knit scale (mm)').fill('');
  await expect(page.getByTestId('stage-state')).toContainText('stale');
});

test('clicking a 3D marker opens the item and applies its fix choice', async ({ page }) => {
  await ready(page);
  // Two 20 mm triangles meeting only at the bounding-box centre (synthetic non-manifold spot).
  const obj = ['v 0 0 0', 'v 20 0 0', 'v 0 20 0', 'v -20 0 0', 'v 0 -20 0', 'f 1 2 3', 'f 1 4 5'];
  await importText(page, 'bowtie.obj', obj.join('\n'));
  const stages = page.getByTestId('mesh-stages');
  await expect(page.getByTestId('next-step')).toContainText('Add recommended repairs');
  await stages
    .getByLabel('Stage to add')
    .selectOption({ label: 'Cut and stitch non-manifold elements' });
  await stages.getByRole('button', { name: 'Add stage' }).click();
  await stages.getByRole('button', { name: 'Run stages' }).click();
  await expect(page.getByTestId('stage-state')).toContainText('recorded result', {
    timeout: 30_000,
  });
  const spots = page.getByTestId('spots-nonmanifold');
  await expect(spots).toContainText('1: 1 non-manifold vertex · cut');
  await expect(page.getByTestId('next-step')).toContainText('set the knit scale');
  // The spot's marker sits at the bounding-box centre, which the viewer keeps at the canvas centre.
  const box = (await page.locator('[data-testid="surface-viewer"] canvas').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator('.canvas-footer')).toContainText(
    'Non-manifold spot 1 · click to choose its fix'
  );
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const popover = page.getByTestId('item-popover');
  await expect(popover).toContainText('Non-manifold spot 1');
  await expect(popover).toContainText('1 non-manifold vertex');
  await expect(popover).toContainText('Last run: cut');
  await expect(popover.getByRole('button', { name: 'Cut' })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await popover.getByRole('button', { name: 'Leave unchanged' }).click();
  await expect(popover).toHaveCount(0);
  await expect(spots).toContainText('left unchanged', { timeout: 30_000 });
  await expect(spots.getByLabel('Cut spot 1')).not.toBeChecked();
  await expect(page.getByTestId('stage-nonmanifold')).toContainText(
    'Non-manifold vertices after: 1 vertices'
  );
  // Escape closes the popover without a change.
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(popover).toContainText('Last run: left unchanged');
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
});

/** Synthetic closed latitude–longitude sphere, radius 50 mm, outward winding. */
function sphereObj(rings: number, segments: number): string {
  const lines = ['v 0 0 50'],
    faces: string[] = [];
  for (let r = 1; r < rings; r++)
    for (let s = 0; s < segments; s++) {
      const theta = (r / rings) * Math.PI,
        phi = (s / segments) * 2 * Math.PI;
      lines.push(
        `v ${50 * Math.sin(theta) * Math.cos(phi)} ${50 * Math.sin(theta) * Math.sin(phi)} ${50 * Math.cos(theta)}`
      );
    }
  lines.push('v 0 0 -50');
  const id = (r: number, s: number) => 2 + (r - 1) * segments + (s % segments),
    south = 2 + (rings - 1) * segments;
  for (let s = 0; s < segments; s++) faces.push(`f 1 ${id(1, s)} ${id(1, s + 1)}`);
  for (let r = 1; r < rings - 1; r++)
    for (let s = 0; s < segments; s++)
      faces.push(
        `f ${id(r, s)} ${id(r + 1, s)} ${id(r + 1, s + 1)}`,
        `f ${id(r, s)} ${id(r + 1, s + 1)} ${id(r, s + 1)}`
      );
  for (let s = 0; s < segments; s++)
    faces.push(`f ${id(rings - 1, s)} ${south} ${id(rings - 1, s + 1)}`);
  return [...lines, ...faces].join('\n');
}

test('the chart stage opens a closed sphere and unlocks network generation', async ({ page }) => {
  await ready(page);
  await importText(page, 'sphere.obj', sphereObj(16, 32));
  await expect(page.locator('.canvas-heading')).toContainText('IMPORTED TRIANGLE MESH');
  const stages = page.getByTestId('mesh-stages');
  await stages.getByLabel('Stage to add').selectOption({ label: 'Rectangular chart' });
  await stages.getByRole('button', { name: 'Add stage' }).click();
  await stages.getByRole('button', { name: 'Run stages' }).click();
  await expect(page.getByTestId('stage-state')).toContainText('recorded result', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('stage-chart')).toContainText(
    'Flipped or degenerate chart triangles: 0 triangles'
  );
  const choices = page.getByTestId('chart-choices');
  await expect(choices.getByLabel('Endpoint 1 vertex')).toBeVisible();
  await expect(choices.getByLabel('Corner 4 position')).toBeVisible();
  await choices.getByRole('button', { name: 'Show corner 1' }).click();
  await expect(page.getByTestId('uv-mapping-status')).toContainText('passes');
  await expect(page.locator('.canvas-heading')).toContainText('CHART-STAGE UV CHART');
  const generate = page.getByRole('button', { name: 'Generate network', exact: true });
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(page.locator('.canvas-heading')).toContainText('Connected geometric network', {
    timeout: 60_000,
  });
  await expect(page.locator('.error-panel')).toHaveCount(0);
});

test('cleanup and isotropic remesh at knit scale feed the chart and generation', async ({
  page,
}) => {
  await ready(page);
  await importText(page, 'sphere.obj', sphereObj(16, 32));
  const stages = page.getByTestId('mesh-stages');
  await stages.getByLabel('Knit scale (mm)').fill('5');
  for (const label of ['Knit-scale cleanup', 'Isotropic remesh', 'Rectangular chart']) {
    await stages.getByLabel('Stage to add').selectOption({ label });
    await stages.getByRole('button', { name: 'Add stage' }).click();
  }
  await stages.getByRole('button', { name: 'Run stages' }).click();
  await expect(page.getByTestId('stage-state')).toContainText('recorded result', {
    timeout: 60_000,
  });
  await expect(page.getByTestId('stage-cleanup')).toContainText('Movement limit: 1.25 mm');
  const remesh = page.getByTestId('stage-remesh');
  await expect(remesh).toContainText('Target edge length: 5 mm');
  await expect(remesh).toContainText('Self-intersecting triangle pairs after: 0 pairs');
  await expect(remesh).toContainText('Target edge length from the knit scale.');
  await expect(page.getByTestId('uv-mapping-status')).toContainText('passes');
  // Annotated export of the charted stage and its short stage report.
  const exports = page.getByRole('group', { name: 'Export stage 3' });
  const objDownload = page.waitForEvent('download');
  await exports.getByRole('button', { name: 'OBJ' }).click();
  const obj = await text(await objDownload);
  expect(obj).toMatch(/^vt /m);
  for (const group of ['surface', 'boundary', 'cut', 'corners'])
    expect(obj).toContain(`\ng ${group}\n`);
  const reportDownload = page.waitForEvent('download');
  await exports.getByRole('button', { name: 'Report' }).click();
  const reportFile = await reportDownload;
  expect(reportFile.suggestedFilename()).toBe('sphere-stage-3-report.json');
  const report = JSON.parse(await text(reportFile));
  expect(report.stages.map((s: { kind: string }) => s.kind)).toEqual([
    'cleanup',
    'remesh',
    'chart',
  ]);
  expect(report.knitScaleM).toBe(0.005);
  expect(report.annotations).toMatchObject({ corners: 4, cutPolylines: 2 });
  const generate = page.getByRole('button', { name: 'Generate network', exact: true });
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(page.locator('.canvas-heading')).toContainText('Connected geometric network', {
    timeout: 60_000,
  });
  await expect(page.locator('.error-panel')).toHaveCount(0);
});
