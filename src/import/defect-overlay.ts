import type { ImportedMeshData, MeshDefects } from '../core/types';

export type DefectLayer =
  | 'nonManifoldEdges'
  | 'nonManifoldVertices'
  | 'inconsistentEdges'
  | 'boundaryEdges'
  | 'degenerateTriangles'
  | 'duplicateTriangles'
  | 'nearCoincident'
  | 'selfIntersections'
  | 'isolatedVertices';

/** Display cap per layer; the inspector states when a layer shows only its first elements. */
export const MAX_OVERLAY_ELEMENTS = 20_000;

export const DEFECT_LAYERS: readonly {
  key: DefectLayer;
  label: string;
  color: string;
  shape: 'edges' | 'vertices' | 'triangles' | 'pairs';
  count: (d: MeshDefects) => number;
}[] = [
  {
    key: 'nonManifoldEdges',
    label: 'Non-manifold edges',
    color: '#ff5c5c',
    shape: 'edges',
    count: (d) => d.nonManifoldEdges.length / 2,
  },
  {
    key: 'nonManifoldVertices',
    label: 'Non-manifold vertices',
    color: '#ff5c5c',
    shape: 'vertices',
    count: (d) => d.nonManifoldVertices.length,
  },
  {
    key: 'inconsistentEdges',
    label: 'Inconsistent winding edges',
    color: '#d09a4e',
    shape: 'edges',
    count: (d) => d.inconsistentEdges.length / 2,
  },
  {
    key: 'boundaryEdges',
    label: 'Boundary edges',
    color: '#5cc8ff',
    shape: 'edges',
    count: (d) => d.boundaryEdges.length / 2,
  },
  {
    key: 'degenerateTriangles',
    label: 'Degenerate triangles',
    color: '#c77dff',
    shape: 'triangles',
    count: (d) => d.degenerateTriangles.length,
  },
  {
    key: 'duplicateTriangles',
    label: 'Duplicate triangles',
    color: '#c77dff',
    shape: 'triangles',
    count: (d) => d.duplicateTriangles.length,
  },
  {
    key: 'nearCoincident',
    label: 'Near-coincident vertex pairs',
    color: '#7dff9a',
    shape: 'pairs',
    count: (d) => d.nearCoincident.pairCount,
  },
  {
    key: 'selfIntersections',
    label: 'Self-intersecting triangles',
    color: '#ffd84d',
    shape: 'triangles',
    count: (d) => d.selfIntersections.triangles.length,
  },
  {
    key: 'isolatedVertices',
    label: 'Isolated vertices',
    color: '#f2f2f2',
    shape: 'vertices',
    count: (d) => d.isolatedVertices.length,
  },
];

export interface DefectOverlay {
  segments: { positions: number[]; color: string }[];
  points: { positions: number[]; color: string }[];
}

function elements(layer: DefectLayer, d: MeshDefects): Uint32Array {
  switch (layer) {
    case 'nonManifoldEdges':
      return d.nonManifoldEdges;
    case 'nonManifoldVertices':
      return d.nonManifoldVertices;
    case 'inconsistentEdges':
      return d.inconsistentEdges;
    case 'boundaryEdges':
      return d.boundaryEdges;
    case 'degenerateTriangles':
      return d.degenerateTriangles;
    case 'duplicateTriangles':
      return d.duplicateTriangles;
    case 'nearCoincident':
      return d.nearCoincident.pairs;
    case 'selfIntersections':
      return d.selfIntersections.triangles;
    case 'isolatedVertices':
      return d.isolatedVertices;
  }
}

/** Centered-meter overlay geometry for the selected layers, capped per layer for rendering. */
export function buildDefectOverlay(
  mesh: ImportedMeshData,
  defects: MeshDefects,
  layers: ReadonlySet<DefectLayer>
): DefectOverlay {
  const p = mesh.positions,
    overlay: DefectOverlay = { segments: [], points: [] };
  const vertex = (out: number[], v: number) => out.push(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
  for (const layer of DEFECT_LAYERS) {
    if (!layers.has(layer.key)) continue;
    const list = elements(layer.key, defects),
      per = layer.shape === 'edges' || layer.shape === 'pairs' ? 2 : 1,
      total = list.length / per,
      shown = Math.min(total, MAX_OVERLAY_ELEMENTS);
    const positions: number[] = [];
    for (let i = 0; i < shown; i++) {
      if (per === 2) {
        vertex(positions, list[i * 2]);
        vertex(positions, list[i * 2 + 1]);
      } else if (layer.shape === 'triangles') {
        const t = list[i],
          [a, b, c] = [mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]];
        for (const [x, y] of [
          [a, b],
          [b, c],
          [c, a],
        ]) {
          vertex(positions, x);
          vertex(positions, y);
        }
      } else vertex(positions, list[i]);
    }
    if (layer.shape === 'vertices') overlay.points.push({ positions, color: layer.color });
    else {
      overlay.segments.push({ positions, color: layer.color });
      // Coincident pairs have zero-length segments; mark their endpoints too.
      if (layer.shape === 'pairs') overlay.points.push({ positions, color: layer.color });
    }
  }
  return overlay;
}
