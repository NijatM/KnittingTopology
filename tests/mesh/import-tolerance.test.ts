import { describe, expect, it } from 'vitest';
import type { MeshUnit } from '../../src/core/types';
import {
  MAX_IMPORTED_TRIANGLES,
  MAX_RAW_TRIANGLES,
  MAX_RAW_VERTICES,
  MAX_TRIANGULATION_WORK,
  parseMeshFile,
  parseRawMesh,
  validateImportedMesh,
  withinWorkingLimits,
} from '../../src/import/mesh';
import { referenceParseV1 } from './reference-v1-parser';

// All fixtures are synthetic and generated deterministically; none is a measured or scanned mesh.
const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const UNITS: MeshUnit[] = ['mm', 'cm', 'm', 'in'];

/** Random OBJ inside the strict v1 subset: planar star-shaped polygons and varied syntax. */
function strictObj(seed: number): { text: string; unit: MeshUnit } {
  const rng = random(seed),
    lines: string[] = [],
    offset = [rng() * 1e3, -rng() * 1e3, rng()].map((v) => Math.round(v));
  const declared: number[][] = [],
    eol = rng() < 0.3 ? '\r\n' : '\n',
    sep = () => (rng() < 0.2 ? '\t' : ' ');
  const vertex = (p: number[]) => {
    declared.push(p);
    lines.push(`v${sep()}${p.join(sep())}${rng() < 0.1 ? ' 1' : ''}`);
  };
  const ref = (index: number, withUV: boolean) => {
    const value = rng() < 0.3 ? index - declared.length : index + 1;
    const style = withUV ? 1 : Math.floor(rng() * 3);
    return style === 0 ? `${value}` : style === 1 ? `${value}/${index + 1}` : `${value}//1`;
  };
  const uvs = rng() < 0.3;
  if (rng() < 0.5) lines.push('mtllib synthetic.mtl', 'o synthetic');
  lines.push('vn 0 0 1');
  const polygons = 1 + Math.floor(rng() * 6);
  for (let k = 0; k < polygons; k++) {
    const n = 3 + Math.floor(rng() * 6),
      c = [rng() * 4, rng() * 4, rng() * 4].map((x) => Math.round(x * 64) / 64),
      normalAxis = Math.floor(rng() * 3),
      u = [0, 0, 0],
      v = [0, 0, 0],
      angles = Array.from({ length: n }, (_, i) => ((i + 0.2 + rng() * 0.6) / n) * 2 * Math.PI),
      first = declared.length;
    u[(normalAxis + 1) % 3] = 1;
    v[(normalAxis + 2) % 3] = 1;
    for (const angle of angles) {
      const r = 0.4 + rng() * 0.6;
      vertex(
        c.map(
          (x, axis) =>
            offset[axis] + x + r * (Math.cos(angle) * u[axis] + Math.sin(angle) * v[axis])
        )
      );
      if (uvs) lines.push(`vt ${rng().toFixed(6)} ${rng().toFixed(6)}`);
    }
    if (rng() < 0.3) lines.push(`# polygon ${k}`, '', `g part${k}`, 's off', 'usemtl red');
    const face = angles.map((_, i) => ref(first + i, uvs));
    if (rng() < 0.3) face.reverse();
    lines.push(`f ${face.join(sep())}${rng() < 0.2 ? ' # trailing comment' : ''}`);
  }
  if (rng() < 0.4 && declared.length > 3) {
    const pick = () => Math.floor(rng() * declared.length);
    lines.push(`f ${pick() + 1} ${pick() + 1} ${pick() + 1}`);
  }
  if (rng() < 0.2) vertex(offset.map((x) => x + 2));
  return { text: lines.join(eol) + (rng() < 0.5 ? eol : ''), unit: UNITS[Math.floor(rng() * 4)] };
}
/** Random STL inside the v1 subset, drawing corners from a small pool so exact welds occur. */
function strictStl(seed: number): ArrayBuffer {
  const rng = random(seed),
    pool = Array.from({ length: 6 + Math.floor(rng() * 6) }, () =>
      [rng(), rng(), rng()].map((v) => Math.fround(Math.round(v * 64) / 16 - 2))
    ),
    facets = Array.from({ length: 1 + Math.floor(rng() * 20) }, () =>
      [0, 1, 2].map(() => pool[Math.floor(rng() * pool.length)])
    );
  facets.push(pool.slice(0, 3));
  if (rng() < 0.5) {
    const text = [
      'solid synthetic',
      ...facets.flatMap((f) => [
        'facet normal 0 0 1',
        'outer loop',
        ...f.map(
          (p) => `vertex ${p.map((v) => (v === 0 && rng() < 0.5 ? '-0' : `${v}`)).join(' ')}`
        ),
        'endloop',
        'endfacet',
      ]),
      'endsolid synthetic',
    ].join('\n');
    return encode(text);
  }
  const data = new ArrayBuffer(84 + facets.length * 50),
    view = new DataView(data);
  view.setUint32(80, facets.length, true);
  facets.forEach((f, t) =>
    f.flat().forEach((v, j) => view.setFloat32(84 + t * 50 + 12 + j * 4, v, true))
  );
  return data;
}

describe('files inside the strict v1 subset produce the identical mesh', () => {
  it('OBJ corpus (400 synthetic files)', () => {
    let compared = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const { text, unit } = strictObj(seed),
        options = { name: 'synthetic.obj', format: 'obj' as const, unit };
      let reference;
      try {
        reference = referenceParseV1(encode(text), options);
        validateImportedMesh(reference);
      } catch {
        continue;
      }
      expect(parseMeshFile(encode(text), options).mesh, `seed ${seed}`).toEqual(reference);
      compared++;
    }
    expect(compared).toBeGreaterThan(300);
  });
  it('STL corpus (300 synthetic ASCII and binary files)', () => {
    let compared = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const data = strictStl(seed),
        options = { name: 'synthetic.stl', format: 'stl' as const, unit: 'mm' as const };
      let reference;
      try {
        reference = referenceParseV1(data, options);
        validateImportedMesh(reference);
      } catch {
        continue;
      }
      expect(parseMeshFile(data, options).mesh, `seed ${seed}`).toEqual(reference);
      compared++;
    }
    expect(compared).toBeGreaterThan(250);
  });
});

const TRIANGLE = 'v 0 0 0\nv 1 0 0\nv 0 1 0\n';
function obj(text: string) {
  return parseMeshFile(encode(text), { name: 'fixture.obj', format: 'obj', unit: 'm' }).mesh;
}
const log = (mesh: { source: { importLog?: { code: string; count: number }[] } }) =>
  Object.fromEntries((mesh.source.importLog ?? []).map((e) => [e.code, e.count]));

describe('tolerant OBJ import with a counted log', () => {
  it.each([
    ['CR-only break', '# comment\rf 1 2 3', 1],
    ['NEL break', '# comment\u0085f 1 2 3', 1],
    ['no-break space', 'f 1 2\u00a03', 1],
    ['trailing CR at end of file', 'f 1 2 3\r', 1],
  ])('reads %s as a separator', (_, statement, lines) => {
    const mesh = obj(`${TRIANGLE}${statement}`);
    expect(mesh.indices).toEqual([0, 1, 2]);
    expect(log(mesh)).toEqual({ 'text-separators-normalized': lines });
  });
  it('splits LS/PS breaks and ignores the resulting unknown statement', () => {
    const mesh = obj(`${TRIANGLE}f 1 2 3\u20284`);
    expect(mesh.indices).toEqual([0, 1, 2]);
    expect(log(mesh)).toEqual({ 'text-separators-normalized': 1, 'obj-statements-ignored': 1 });
  });
  it('joins backslash continuations with OBJ semantics', () => {
    const mesh = obj(`${TRIANGLE}f 1 2 \\\n 3\ng group \\\nf 1 2 3`);
    expect(mesh.indices).toEqual([0, 1, 2]);
    expect(log(mesh)).toEqual({ 'obj-line-continuations-joined': 2 });
    expect(mesh.source.notes.at(-1)).toBe('Ignored appearance/group statements: g.');
  });
  it('ignores and counts lines, points, free-form and unknown statements', () => {
    const mesh = obj(`${TRIANGLE}l 1 2\np 1\nsurf 0 1 0 1 1 2 3\ncall other.obj\nf 1 2 3`);
    expect(log(mesh)).toEqual({ 'obj-statements-ignored': 4 });
  });
  it('ignores homogeneous weights and vertex colours without moving positions', () => {
    const mesh = obj('v 0 0 0 2\nv 1 0 0 1 0.5 0.2 0.1\nv 0 1 0 0.3 0.3 0.3\nf 1 2 3');
    expect(mesh.positions).toEqual([-0.5, -0.5, 0, 0.5, -0.5, 0, -0.5, 0.5, 0]);
    expect(log(mesh)).toEqual({ 'obj-vertex-weights-ignored': 1, 'obj-vertex-colors-ignored': 2 });
  });
  it('resolves forward references after reading and keeps declared order', () => {
    const mesh = obj('f 1 2 3\nv 0 0 0\nv 1 0 0\nv 0 1 0');
    expect(mesh.indices).toEqual([0, 1, 2]);
    expect(log(mesh)).toEqual({ 'obj-forward-references-resolved': 1 });
  });
  it.each([
    ['zero index', 'f 0 2 3'],
    ['out-of-range index', 'f 1 2 9'],
    ['negative range', 'f -4 -2 -1'],
    ['fractional index', 'f 1.5 2 3'],
    ['bad slash syntax', 'f 1/ 2 3'],
  ])('drops a face with %s and counts it', (_, face) => {
    const mesh = obj(`${TRIANGLE}${face}\nf 1 2 3`);
    expect(mesh.indices).toEqual([0, 1, 2]);
    expect(log(mesh)).toEqual({ 'faces-dropped-invalid-reference': 1 });
  });
  it.each(['NaN', 'Infinity', '1e999', '0xff'])(
    'drops vertex coordinate %s, its faces, and renumbers the rest in order',
    (value) => {
      const mesh = obj(`v ${value} 0 0\n${TRIANGLE}f 1 2 3\nf 4 2 3`);
      expect(mesh.positions).toHaveLength(9);
      expect(mesh.indices).toEqual([2, 0, 1]);
      expect(log(mesh)).toEqual({
        'invalid-vertices-dropped': 1,
        'faces-dropped-invalid-reference': 1,
      });
    }
  );
  it('keeps repeated-index triangles verbatim but collapses repeated polygon corners', () => {
    expect(obj(`${TRIANGLE}f 1 2 3\nf 1 1 2`).indices).toEqual([0, 1, 2, 0, 0, 1]);
    const mesh = obj(`${TRIANGLE}f 1 2 3 1\nf 1 1 2 2\nf 1 2`);
    expect(mesh.indices).toEqual([0, 1, 2]);
    expect(log(mesh)).toEqual({
      'faces-dropped-too-few-vertices': 2,
      'faces-repeated-vertices-collapsed': 2,
    });
  });
  it('triangulates self-crossing, touching and nonplanar polygons by counted fallback', () => {
    const cases: [string, number][] = [
      ['v 0 0 0\nv 1 1 0\nv 0 1 0\nv 1 0 0\nf 1 2 3 4', 2],
      ['v 0 0 0\nv 2 0 0\nv 2 2 0\nv 1 0 0\nv 0 2 0\nf 1 2 3 4 5', 3],
      ['v 0 0 0\nv 1 0 0\nv 1 1 0.1\nv 0 1 0\nf 1 2 3 4', 2],
    ];
    for (const [text, triangles] of cases) {
      const mesh = obj(text);
      expect(mesh.indices).toHaveLength(triangles * 3);
      expect(log(mesh)).toEqual({ 'polygons-fallback-triangulated': 1 });
    }
    // The nonplanar quad keeps its winding: both triangles face +z in projection.
    const quad = obj(cases[2][0]);
    for (let i = 0; i < 6; i += 3) {
      const [a, b, c] = quad.indices
        .slice(i, i + 3)
        .map((v) => quad.positions.slice(v * 3, v * 3 + 2));
      expect((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])).toBeGreaterThan(0);
    }
  });
  it('fans polygons above 256 sides', () => {
    const n = 300,
      vertices = Array.from(
        { length: n },
        (_, i) => `v ${Math.cos((i / n) * 2 * Math.PI)} ${Math.sin((i / n) * 2 * Math.PI)} 0`
      ).join('\n'),
      mesh = obj(`${vertices}\nf ${Array.from({ length: n }, (_, i) => i + 1).join(' ')}`);
    expect(mesh.indices).toHaveLength((n - 2) * 3);
    expect(mesh.indices.slice(0, 6)).toEqual([0, 1, 2, 0, 2, 3]);
    expect(log(mesh)).toEqual({ 'polygons-fallback-triangulated': 1 });
  });
  it('replaces invalid UTF-8 outside geometry and still rejects NUL bytes and long lines', () => {
    const bytes = new Uint8Array([
      ...new TextEncoder().encode(`${TRIANGLE}# `),
      0xff,
      0x0a,
      ...new TextEncoder().encode('f 1 2 3'),
    ]);
    const mesh = parseMeshFile(bytes.buffer, { name: 'a.obj', format: 'obj', unit: 'm' }).mesh;
    expect(log(mesh)).toEqual({ 'invalid-utf8-replaced': 1 });
    expect(() => obj(`${TRIANGLE}f 1 2 3\n\0`)).toThrow(/NUL/);
    expect(() => obj(`${TRIANGLE}#${'#'.repeat(65536)}`)).toThrow(/65536/);
    expect(() => obj('l 1 2')).toThrow(/no readable triangle/);
  });
  it('enforces cumulative triangulation work deterministically', () => {
    const vertices = Array.from(
      { length: 256 },
      (_, i) => `v ${Math.cos((i / 256) * Math.PI * 2)} ${Math.sin((i / 256) * Math.PI * 2)} 0`
    ).join('\n');
    const face = `f ${Array.from({ length: 256 }, (_, i) => i + 1).join(' ')}\n`;
    expect(obj(`${vertices}\n${face}`).indices).toHaveLength(254 * 3);
    expect(() =>
      parseRawMesh(
        encode(`${vertices}\n${face.repeat(Math.ceil(MAX_TRIANGULATION_WORK / 100_000))}`),
        {
          name: 'a.obj',
          format: 'obj',
          unit: 'm',
        }
      )
    ).toThrow(`cumulative polygon triangulation work exceeds ${MAX_TRIANGULATION_WORK} operations`);
    // Parses about 2,000 polygons of 256 sides before the bound; slow but bounded.
  }, 60_000);
});

describe('working and raw size limits', () => {
  it('parses above the working limit as a raw mesh but refuses it as a stored mesh', () => {
    const text = `${TRIANGLE}${'f 1 2 3\n'.repeat(MAX_IMPORTED_TRIANGLES + 1)}`,
      options = { name: 'big.obj', format: 'obj' as const, unit: 'm' as const };
    const raw = parseRawMesh(encode(text), options);
    expect(raw.indices).toHaveLength((MAX_IMPORTED_TRIANGLES + 1) * 3);
    expect(withinWorkingLimits(raw)).toBe(false);
    expect(() => parseMeshFile(encode(text), options)).toThrow(
      /triangle limit exceeded.*working size/
    );
  });
  it('enforces the raw vertex and triangle limits during parsing', () => {
    const options = { name: 'huge.obj', format: 'obj' as const, unit: 'm' as const };
    expect(() => parseRawMesh(encode('v 0 0 0\n'.repeat(MAX_RAW_VERTICES + 1)), options)).toThrow(
      /vertex limit exceeded/
    );
    const polygon = `f ${Array.from({ length: 1002 }, () => 1).join(' ')}\n`;
    expect(() =>
      parseRawMesh(
        encode(`${TRIANGLE}${polygon.repeat(Math.ceil(MAX_RAW_TRIANGLES / 1000) + 1)}`),
        options
      )
    ).toThrow(/triangle limit exceeded/);
  });
});

type Triangle = number[][];
const A: Triangle = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 1, 0],
];
const B: Triangle = [
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0],
];
function asciiStl(triangles: Triangle[]) {
  return `solid s\n${triangles.map((t) => `facet normal 0 0 1\nouter loop\n${t.map((v) => `vertex ${v.join(' ')}`).join('\n')}\nendloop\nendfacet`).join('\n')}\nendsolid s`;
}
function binaryStl(triangles: Triangle[], count = triangles.length, extra = 0) {
  const data = new ArrayBuffer(84 + triangles.length * 50 + extra),
    view = new DataView(data);
  new Uint8Array(data).set(new TextEncoder().encode('solid header'));
  view.setUint32(80, count, true);
  triangles.forEach((t, i) =>
    t.flat().forEach((v, j) => view.setFloat32(84 + i * 50 + 12 + j * 4, v, true))
  );
  return data;
}
const stl = (data: ArrayBuffer | string) =>
  parseMeshFile(typeof data === 'string' ? encode(data) : data, {
    name: 'fixture.stl',
    format: 'stl',
    unit: 'm',
  }).mesh;

describe('tolerant STL import', () => {
  it('recovers a mismatched binary count from the length and ignores trailing bytes', () => {
    const recovered = stl(binaryStl([A, B], 10));
    expect(recovered.indices).toEqual([0, 1, 2, 1, 3, 2]);
    expect(log(recovered)).toEqual({ 'stl-binary-count-recovered': 1 });
    const zero = stl(binaryStl([A, B], 0));
    expect(zero.indices).toHaveLength(6);
    const trailing = stl(binaryStl([A, B], 1, 57));
    expect(trailing.indices).toEqual([0, 1, 2]);
    expect(log(trailing)).toEqual({ 'stl-binary-trailing-bytes-ignored': 107 });
  });
  it('still rejects files without one complete record and hostile exact counts', () => {
    expect(() => stl(binaryStl([A]).slice(0, -1))).toThrow(/neither/);
    const hostile = new ArrayBuffer(84);
    new DataView(hostile).setUint32(80, 0xffffffff, true);
    expect(() => stl(hostile)).toThrow(/Mesh import/);
    const exact = new ArrayBuffer(84 + (MAX_RAW_TRIANGLES + 1) * 50);
    new DataView(exact).setUint32(80, MAX_RAW_TRIANGLES + 1, true);
    expect(() => stl(exact)).toThrow(/excessive binary STL facet count/);
  });
  it('ignores non-finite normals and drops non-finite facets', () => {
    const data = binaryStl([A, B]);
    new DataView(data).setFloat32(84, NaN, true);
    new DataView(data).setFloat32(134 + 12, Infinity, true);
    const mesh = stl(data);
    expect(mesh.indices).toEqual([0, 1, 2]);
    expect(log(mesh)).toEqual({ 'stl-invalid-normals-ignored': 1, 'facets-dropped-nonfinite': 1 });
  });
  it.each([
    [
      'missing endfacet',
      (t: string) => t.replace('endfacet', ''),
      { 'stl-structure-tolerated': 1 },
    ],
    [
      'missing endsolid',
      (t: string) => t.replace('endsolid s', ''),
      { 'stl-structure-tolerated': 1 },
    ],
    [
      'missing outer loop',
      (t: string) => t.replace('outer loop', ''),
      { 'stl-structure-tolerated': 1 },
    ],
    [
      'unknown lines',
      (t: string) => t.replace('endloop', 'color 1 0 0\nendloop'),
      { 'stl-lines-ignored': 1 },
    ],
    [
      'upper-case keywords and second solid',
      (t: string) => `${t.toUpperCase()}\nsolid two\nendsolid two`,
      { 'stl-solids-merged': 1 },
    ],
  ])('tolerates %s in ASCII STL', (_, edit, expected) => {
    const mesh = stl(edit(asciiStl([A])));
    expect(mesh.indices).toEqual([0, 1, 2]);
    expect(log(mesh)).toEqual(expected);
  });
  it('triangulates ASCII polygons with more than three vertices and drops incomplete facets', () => {
    const quad = stl(asciiStl([A]).replace('endloop', 'vertex 1 1 0\nendloop'));
    expect(quad.indices).toHaveLength(6);
    expect(log(quad)).toEqual({ 'polygons-fallback-triangulated': 1 });
    const trailing = stl(`${asciiStl([A])}\nfacet normal 0 0 1`);
    expect(trailing.indices).toEqual([0, 1, 2]);
    expect(log(trailing)).toEqual({
      'stl-structure-tolerated': 1,
      'faces-dropped-too-few-vertices': 1,
    });
  });
});

/** Synthetic PLY writer for the parser tests (independent of the stage exporter). */
function ply(
  format: 'ascii' | 'binary_little_endian' | 'binary_big_endian',
  vertices: number[][],
  faces: number[][],
  extras = false
): ArrayBuffer {
  const header = [
    'ply',
    `format ${format} 1.0`,
    'comment synthetic fixture',
    `element vertex ${vertices.length}`,
    'property double x',
    'property double y',
    'property double z',
    ...(extras ? ['property uchar red', 'property float nx'] : []),
    `element face ${faces.length}`,
    'property list uchar int vertex_indices',
    ...(extras
      ? ['property int flags', `element edge 1`, 'property int vertex1', 'property int vertex2']
      : []),
    'end_header',
  ].join('\n');
  if (format === 'ascii') {
    const body = [
      ...vertices.map((v) => [...v, ...(extras ? [255, 0.5] : [])].join(' ')),
      ...faces.map((f) => [f.length, ...f, ...(extras ? [7] : [])].join(' ')),
      ...(extras ? ['0 1'] : []),
    ].join('\n');
    return encode(`${header}\n${body}\n`);
  }
  const little = format === 'binary_little_endian',
    head = new TextEncoder().encode(`${header}\n`),
    size =
      vertices.length * (24 + (extras ? 5 : 0)) +
      faces.reduce((s, f) => s + 1 + f.length * 4 + (extras ? 4 : 0), 0) +
      (extras ? 8 : 0),
    data = new ArrayBuffer(head.length + size),
    view = new DataView(data);
  new Uint8Array(data).set(head);
  let o = head.length;
  for (const v of vertices) {
    for (const x of v) (view.setFloat64(o, x, little), (o += 8));
    if (extras) (view.setUint8(o, 255), view.setFloat32(o + 1, 0.5, little), (o += 5));
  }
  for (const f of faces) {
    view.setUint8(o++, f.length);
    for (const i of f) (view.setInt32(o, i, little), (o += 4));
    if (extras) (view.setInt32(o, 7, little), (o += 4));
  }
  if (extras) (view.setInt32(o, 0, little), view.setInt32(o + 4, 1, little));
  return data;
}
const plyMesh = (data: ArrayBuffer) =>
  parseMeshFile(data, { name: 'fixture.ply', format: 'ply', unit: 'mm' }).mesh;
const SQUARE = [
  [0, 0, 0],
  [10, 0, 0],
  [10, 10, 0],
  [0, 10, 0],
  [5, 5, 50],
];

describe('PLY import', () => {
  it.each(['ascii', 'binary_little_endian', 'binary_big_endian'] as const)(
    'reads %s vertices and polygon faces with declared vertex identities',
    (format) => {
      const mesh = plyMesh(ply(format, SQUARE, [[0, 1, 2, 3]]));
      expect(mesh.source).toMatchObject({
        format: format === 'ascii' ? 'ply-ascii' : 'ply-binary',
        indexing: 'ply-indices',
        unit: 'mm',
      });
      [0.005, 0.005, 0.025].forEach((v, axis) =>
        expect(mesh.source.centerMeters[axis]).toBeCloseTo(v, 15)
      );
      expect(mesh.positions).toHaveLength(15);
      expect(mesh.indices).toEqual([3, 0, 1, 1, 2, 3]);
      expect(mesh.source.importLog).toBeUndefined();
      expect(validateImportedMesh(JSON.parse(JSON.stringify(mesh)))).toEqual(mesh);
    }
  );
  it.each(['ascii', 'binary_little_endian', 'binary_big_endian'] as const)(
    'skips and counts other %s elements and properties',
    (format) => {
      const mesh = plyMesh(
        ply(
          format,
          SQUARE,
          [
            [0, 1, 2],
            [0, 2, 3],
          ],
          true
        )
      );
      expect(mesh.indices).toEqual([0, 1, 2, 0, 2, 3]);
      expect(log(mesh)).toEqual({ 'ply-elements-ignored': 1, 'ply-properties-ignored': 3 });
    }
  );
  it('drops faces with out-of-range indices and vertices with non-finite coordinates', () => {
    const mesh = plyMesh(
      ply(
        'binary_little_endian',
        [...SQUARE, [NaN, 0, 0]],
        [
          [0, 1, 2],
          [0, 2, 9],
          [5, 1, 2],
          [0, 1],
        ]
      )
    );
    expect(mesh.indices).toEqual([0, 1, 2]);
    expect(mesh.positions).toHaveLength(15);
    expect(log(mesh)).toEqual({
      'invalid-vertices-dropped': 1,
      'faces-dropped-invalid-reference': 2,
      'faces-dropped-too-few-vertices': 1,
    });
  });
  it.each([
    ['missing magic', (t: string) => t.replace('ply\n', 'plx\n'), /begin with "ply"/],
    ['missing format', (t: string) => t.replace(/format .*\n/, ''), /format line/],
    ['unknown version', (t: string) => t.replace('1.0', '2.0'), /format line/],
    [
      'no faces',
      (t: string) => t.replace(/element face[\s\S]*end_header/, 'end_header'),
      /vertex and face/,
    ],
    ['missing z', (t: string) => t.replace('property double z\n', ''), /x, y and z/],
    ['truncated body', (t: string) => t.slice(0, t.lastIndexOf('\n3 ')), /truncated/],
    ['missing end_header', (t: string) => t.replace('end_header', 'end'), /end_header/],
  ])('rejects %s', (_, edit, error) => {
    const text = new TextDecoder().decode(ply('ascii', SQUARE, [[0, 1, 2]]));
    expect(() => plyMesh(encode(edit(text)))).toThrow(error);
  });
  it('rejects hostile binary counts before allocating records', () => {
    const data = ply('binary_little_endian', SQUARE, [[0, 1, 2]]),
      text = new TextDecoder('latin1').decode(data).replace('element face 1', 'element face 9');
    expect(() => plyMesh(Uint8Array.from(text, (c) => c.charCodeAt(0)).buffer)).toThrow(
      /truncated/
    );
    const many = new TextDecoder('latin1')
      .decode(data)
      .replace('element vertex 5', `element vertex ${MAX_RAW_VERTICES + 1}`);
    expect(() => plyMesh(Uint8Array.from(many, (c) => c.charCodeAt(0)).buffer)).toThrow(
      /vertex limit/
    );
  });
});
