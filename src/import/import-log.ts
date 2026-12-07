import type { ImportLogCode, ImportLogEntry } from '../core/types';

/** Fixed vocabulary in display and storage order. */
export const IMPORT_LOG_CODES = [
  'invalid-utf8-replaced',
  'text-separators-normalized',
  'obj-line-continuations-joined',
  'obj-statements-ignored',
  'obj-vertex-weights-ignored',
  'obj-vertex-colors-ignored',
  'obj-forward-references-resolved',
  'ply-elements-ignored',
  'ply-properties-ignored',
  'stl-binary-count-recovered',
  'stl-binary-trailing-bytes-ignored',
  'stl-structure-tolerated',
  'stl-solids-merged',
  'stl-invalid-normals-ignored',
  'stl-lines-ignored',
  'invalid-vertices-dropped',
  'faces-dropped-invalid-reference',
  'faces-dropped-too-few-vertices',
  'facets-dropped-nonfinite',
  'faces-repeated-vertices-collapsed',
  'polygons-fallback-triangulated',
] as const satisfies readonly ImportLogCode[];
type Exhaustive<T extends never> = T;
export type MissingImportLogCodes = Exhaustive<
  Exclude<ImportLogCode, (typeof IMPORT_LOG_CODES)[number]>
>;

export const IMPORT_LOG_LABELS: Readonly<Record<ImportLogCode, string>> = {
  'invalid-utf8-replaced': 'Invalid UTF-8 byte sequences replaced',
  'text-separators-normalized':
    'Lines split at CR, NEL, LS or PS breaks, or with other Unicode whitespace read as spaces',
  'obj-line-continuations-joined': 'OBJ backslash line continuations joined',
  'obj-statements-ignored': 'Unsupported OBJ statements ignored (lines, points, free-form, other)',
  'obj-vertex-weights-ignored': 'OBJ homogeneous vertex weights ignored',
  'obj-vertex-colors-ignored': 'OBJ per-vertex colours ignored',
  'obj-forward-references-resolved': 'OBJ faces referring to later vertices resolved after reading',
  'ply-elements-ignored': 'PLY elements other than vertex and face ignored',
  'ply-properties-ignored': 'PLY properties other than x, y, z and face indices ignored',
  'stl-binary-count-recovered': 'Binary STL facet count recovered from the file length',
  'stl-binary-trailing-bytes-ignored': 'Binary STL bytes after the declared facets ignored',
  'stl-structure-tolerated': 'ASCII STL missing or misplaced structural keywords tolerated',
  'stl-solids-merged': 'Additional ASCII STL solids merged into one mesh',
  'stl-invalid-normals-ignored': 'Missing or non-finite STL facet normals ignored',
  'stl-lines-ignored': 'Unrecognized ASCII STL lines ignored',
  'invalid-vertices-dropped': 'Vertices with missing or non-finite coordinates dropped',
  'faces-dropped-invalid-reference': 'Faces with invalid or out-of-range vertex references dropped',
  'faces-dropped-too-few-vertices': 'Faces with fewer than three distinct vertices dropped',
  'facets-dropped-nonfinite': 'STL facets with non-finite coordinates dropped',
  'faces-repeated-vertices-collapsed': 'Consecutive repeated polygon vertices collapsed',
  'polygons-fallback-triangulated':
    'Polygons outside the strict planar simple subset triangulated by fallback ear clipping or fan',
};

export class ImportLog {
  private readonly counts = new Map<ImportLogCode, number>();
  add(code: ImportLogCode, count = 1): void {
    if (count > 0) this.counts.set(code, (this.counts.get(code) ?? 0) + count);
  }
  entries(): ImportLogEntry[] {
    return IMPORT_LOG_CODES.filter((code) => this.counts.has(code)).map((code) => ({
      code,
      count: this.counts.get(code)!,
    }));
  }
}

/** Saved logs must use the vocabulary, positive counts and canonical order; nothing is repaired. */
export function validImportLog(value: unknown): value is ImportLogEntry[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > IMPORT_LOG_CODES.length)
    return false;
  let previous = -1;
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 2) return false;
    const { code, count } = entry as Record<string, unknown>;
    const position = IMPORT_LOG_CODES.indexOf(code as ImportLogCode);
    if (position <= previous || !Number.isSafeInteger(count) || (count as number) < 1) return false;
    previous = position;
  }
  return true;
}
