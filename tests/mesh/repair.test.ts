import { describe, expect, it } from 'vitest';
import { analyzeMesh, buildEdgeTable, edgeCount } from '../../src/mesh/analysis';
import { fillHole, MAX_FILL_LOOP } from '../../src/mesh/fill';
import { selfIntersections, trianglesIntersect } from '../../src/mesh/intersect';
import {
  cleanTriangles,
  cutNonManifold,
  orientMesh,
  removeSmallComponents,
  repairSelfIntersections,
  sewCracks,
  weldVertices,
} from '../../src/mesh/repair';
import { boundaryLoops, splitFans, manifoldTwins } from '../../src/mesh/topology';
import { grid, signedVolume, sphere, type TestMesh } from './fixtures';

// All meshes here are synthetic analytic constructions; none is measured or downloaded.
const stats = (m: TestMesh) => analyzeMesh(m.positions, m.indices);
function merge(...parts: TestMesh[]): TestMesh {
  const positions: number[] = [],
    indices: number[] = [];
  for (const part of parts) {
    const base = positions.length / 3;
    positions.push(...part.positions);
    indices.push(...part.indices.map((v) => v + base));
  }
  return { positions, indices };
}
function moved(m: TestMesh, dx: number, dy: number, dz: number): TestMesh {
  return { ...m, positions: m.positions.map((v, i) => v + [dx, dy, dz][i % 3]) };
}

describe('triangle–triangle intersection', () => {
  const t = (...v: number[]) => [v.slice(0, 3), v.slice(3, 6), v.slice(6, 9)];
  const base = t(0, 0, 0, 1, 0, 0, 0, 1, 0);
  it('separates crossing, separated, touching and coplanar cases', () => {
    expect(trianglesIntersect(base, t(0.2, 0.2, -1, 0.2, 0.2, 1, 0.8, 0.8, 0))).toBe(true);
    expect(trianglesIntersect(base, t(0, 0, 0.5, 1, 0, 0.5, 0, 1, 0.5))).toBe(false);
    expect(trianglesIntersect(base, t(2, 2, -1, 2, 2, 1, 3, 3, 0))).toBe(false);
    // Touching at a point is an intersection of closed triangles.
    expect(trianglesIntersect(base, t(0.25, 0.25, 0, 0.25, 0.25, 1, 1, 1, 1))).toBe(true);
    expect(trianglesIntersect(base, t(0.2, 0.2, 0, 2, 0.2, 0, 0.2, 2, 0))).toBe(true);
    expect(trianglesIntersect(base, t(2, 0, 0, 3, 0, 0, 2, 1, 0))).toBe(false);
    expect(trianglesIntersect(base, t(0.1, 0.1, 0, 0.2, 0.1, 0, 0.1, 0.2, 0))).toBe(true);
  });
  it('finds sheet crossings but no self-intersections in a closed sphere', () => {
    expect(selfIntersections(sphere(12, 24).positions, sphere(12, 24).indices).pairCount).toBe(0);
    const flat = grid(6),
      upright = {
        positions: grid(6).positions.flatMap((v, i, all) =>
          i % 3 === 0 ? [all[i], 0.013, all[i + 1]] : []
        ),
        indices: grid(6).indices,
      },
      found = selfIntersections(merge(flat, upright).positions, merge(flat, upright).indices);
    expect(found.pairCount).toBeGreaterThan(0);
    expect(found.truncated).toBe(false);
    // Every listed pair has one triangle from each sheet (72 triangles each).
    for (let i = 0; i < found.pairs.length; i += 2) {
      expect(found.pairs[i]).toBeLessThan(72);
      expect(found.pairs[i + 1]).toBeGreaterThanOrEqual(72);
    }
  });
  it('does not report triangles that only touch at unwelded duplicate vertices', () => {
    const flat = grid(6),
      // A second sheet folded up along the x = 0.5 edge, with its own copies of the seam vertices.
      folded = {
        positions: flat.positions.flatMap((v, i, all) =>
          i % 3 === 0 ? [0.5, all[i + 1], all[i] + 0.5] : []
        ),
        indices: flat.indices,
      },
      // A third sheet touching the first only at the corner (0.5, 0.5, 0) (a bowtie).
      corner = moved(flat, 1, 1, 0);
    const seam = merge(flat, folded),
      bowtie = merge(flat, corner);
    expect(selfIntersections(seam.positions, seam.indices).pairCount).toBe(0);
    expect(selfIntersections(bowtie.positions, bowtie.indices).pairCount).toBe(0);
    // A real crossing next to the duplicated seam is still found.
    const crossing = merge(flat, folded, moved(folded, -0.43, 0, -0.5));
    expect(selfIntersections(crossing.positions, crossing.indices).pairCount).toBeGreaterThan(0);
  });
});

describe('Liepa hole filling', () => {
  function holed(n: number, radius: number, height = (x: number, y: number) => 0 * x * y) {
    const g = grid(n, 1, height),
      keep: number[] = [];
    for (let t = 0; t < g.indices.length / 3; t++) {
      const c = [0, 1].map(
        (axis) =>
          (g.positions[g.indices[t * 3] * 3 + axis] +
            g.positions[g.indices[t * 3 + 1] * 3 + axis] +
            g.positions[g.indices[t * 3 + 2] * 3 + axis]) /
          3
      );
      if (Math.hypot(c[0], c[1]) > radius) keep.push(...g.indices.slice(t * 3, t * 3 + 3));
    }
    return { positions: g.positions, indices: keep };
  }
  function fillInner(m: TestMesh) {
    const count = m.positions.length / 3,
      table = buildEdgeTable(m.indices, count),
      loops = boundaryLoops(m.indices, count, table);
    // The inner loop is the shorter one.
    const inner = loops.sort((a, b) => a.vertices.length - b.vertices.length)[0],
      outer = inner.halfEdges.map((h) => m.indices[h - (h % 3) + (((h % 3) + 2) % 3)]),
      neighbors = (v: number) => {
        const set = new Set<number>();
        for (let t = 0; t < m.indices.length / 3; t++) {
          const tri = m.indices.slice(t * 3, t * 3 + 3);
          if (tri.includes(v)) tri.filter((w) => w !== v).forEach((w) => set.add(w));
        }
        return [...set];
      };
    const filled = fillHole(m.positions, { vertices: inner.vertices, outer }, { neighbors })!;
    return {
      filled,
      mesh: {
        positions: [...m.positions, ...filled.positions],
        indices: [...m.indices, ...filled.triangles],
      },
    };
  }
  it('closes a planar hole in the plane with consistent winding and rim density', () => {
    const { filled, mesh } = fillInner(holed(16, 0.3));
    const s = stats(mesh);
    expect(s.inconsistentEdges).toBe(0);
    expect(s.nonManifoldEdges).toBe(0);
    expect(s.degenerateTriangles).toBe(0);
    // Only the outer square boundary remains: 4 × 16 edges.
    expect(s.boundaryEdges).toBe(64);
    expect(filled.newVertices).toBeGreaterThan(0);
    for (let i = 2; i < filled.positions.length; i += 3)
      expect(Math.abs(filled.positions[i])).toBeLessThan(1e-9);
    // Normals keep +z: every new triangle has positive signed area in XY.
    const p = mesh.positions;
    for (let t = 0; t < filled.triangles.length; t += 3) {
      const [a, b, c] = filled.triangles.slice(t, t + 3).map((v) => v * 3);
      expect(
        (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a])
      ).toBeGreaterThan(0);
    }
  });
  it('fairs a curved hole close to the surrounding surface', () => {
    const bowl = (x: number, y: number) => 0.4 * (x * x + y * y);
    const { filled } = fillInner(holed(20, 0.25, bowl));
    // Umbrella fairing approximates the smooth bowl; it does not reproduce it exactly.
    for (let i = 0; i < filled.positions.length; i += 3) {
      const [x, y, z] = filled.positions.slice(i, i + 3);
      expect(Math.abs(z - bowl(x, y))).toBeLessThan(0.01);
    }
  });
  it('refuses loops beyond the dynamic-programming bound', () => {
    const vertices = Array.from({ length: MAX_FILL_LOOP + 1 }, (_, i) => i),
      positions = vertices.flatMap((i) => [Math.cos(i), Math.sin(i), 0]);
    expect(fillHole(positions, { vertices, outer: vertices.map(() => -1) })).toBeNull();
  });
});

describe('weld and crack sewing', () => {
  // Two halves of a grid whose seam vertices are duplicated (distinct indices).
  function split(offset: number): TestMesh {
    const left = grid(4, 1),
      right = moved(grid(4, 1), 1 + offset, 0, 0);
    return merge(left, right);
  }
  it('merges exactly coincident seam vertices into one component', () => {
    const m = split(0),
      before = stats(m),
      welded = weldVertices(m, 1e-9);
    expect(before.components).toBe(2);
    expect(welded.merged).toBe(5);
    expect(welded.maxMoveM).toBe(0);
    const after = stats(welded.mesh);
    expect(after.components).toBe(1);
    expect(after.boundaryEdges).toBe(before.boundaryEdges - 8);
    expect(after.nonManifoldEdges).toBe(0);
  });
  it('reports the displacement of near-coincident vertices and respects the tolerance', () => {
    const m = split(1e-6);
    expect(weldVertices(m, 5e-7).merged).toBe(0);
    const welded = weldVertices(m, 2e-6);
    expect(welded.merged).toBe(5);
    expect(welded.maxMoveM).toBeCloseTo(1e-6, 12);
  });
  it('drops UVs when merged vertices disagree on them', () => {
    const g = grid(2),
      copy = {
        positions: [...g.positions],
        indices: g.indices.map((v) => v),
        uvs: g.uvs!.map((u) => u + 1),
      },
      both = { ...merge(g, copy), uvs: [...g.uvs!, ...copy.uvs] };
    expect(weldVertices(both, 1e-9).uvsDropped).toBe(true);
    expect(weldVertices({ ...g }, 1e-9).uvsDropped).toBe(false);
  });
  it('sews a T-junction crack between differently sampled sides', () => {
    // Left: 2 × 2 grid on [−1, 0]; right: 2 × 3 grid on [0, 1] with an extra seam vertex.
    const left = moved(grid(2, 1), -0.5, 0, 0),
      right: TestMesh = { positions: [], indices: [] };
    for (let j = 0; j <= 3; j++)
      for (let i = 0; i <= 2; i++) right.positions.push(i / 2, j / 3 - 0.5, 0);
    for (let j = 0; j < 3; j++)
      for (let i = 0; i < 2; i++) {
        const a = j * 3 + i;
        right.indices.push(a, a + 1, a + 4, a, a + 4, a + 3);
      }
    const m = merge(left, right),
      sewn = sewCracks(m, 1e-6),
      after = stats(sewn.mesh);
    expect(sewn.merged).toBe(2);
    expect(sewn.splitEdges).toBeGreaterThan(0);
    expect(after.components).toBe(1);
    expect(after.nonManifoldEdges).toBe(0);
    expect(after.inconsistentEdges).toBe(0);
    // Outer boundary only: left 2 + 2 + 2 edges, right 2 + 2 + 3 edges; the seam is closed.
    expect(after.boundaryEdges).toBe(sewn.boundaryAfter);
    expect(sewn.boundaryAfter).toBe(13);
    expect(sewn.boundaryBefore).toBe(13 + 2 + 3);
  });
});

describe('degenerate and duplicate cleanup', () => {
  // A T-junction closed by a zero-area cap (0, 3, 1) with 3 the midpoint of 0–1.
  const cap: TestMesh = {
    positions: [0, 0, 0, 2, 0, 0, 1, 1, 0, 1, 0, 0, 1, -1, 0],
    indices: [0, 1, 2, 0, 4, 3, 3, 4, 1, 0, 3, 1],
  };
  it('splits the neighbour across a cap and removes the cap, keeping the surface closed', () => {
    expect(stats(cap).degenerateTriangles).toBe(1);
    const cleaned = cleanTriangles(cap, 1e-9, 1e-20),
      s = stats(cleaned.mesh);
    expect(cleaned.capsSplit).toBe(1);
    expect(s.degenerateTriangles).toBe(0);
    expect(s.triangles).toBe(4);
    expect(s.boundaryEdges).toBe(4);
    expect(s.inconsistentEdges).toBe(0);
    expect(cleaned.remainingDegenerate).toBe(0);
  });
  it('collapses needles and removes collapsed and duplicate triangles', () => {
    const m: TestMesh = {
      positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1e-12, 0, 1, 1, 0],
      // Needle (1, 3, 2) has the 1e-12 edge 1–3; (0, 1, 2) appears twice; (0, 0, 2) is collapsed.
      indices: [0, 1, 2, 0, 1, 2, 0, 0, 2, 1, 3, 2, 1, 4, 2],
    };
    const cleaned = cleanTriangles(m, 1e-9, 1e-20);
    expect(cleaned.collapsedRemoved).toBe(1);
    expect(cleaned.duplicatesRemoved).toBeGreaterThanOrEqual(1);
    expect(cleaned.needlesCollapsed).toBe(1);
    const s = stats(cleaned.mesh);
    expect(s.collapsedTriangles + s.duplicateTriangles + s.degenerateTriangles).toBe(0);
    expect(cleaned.droppedVertices).toBe(1);
  });
});

describe('non-manifold cut and stitch', () => {
  it('detaches a fin and keeps the flat sheet stitched', () => {
    const m: TestMesh = {
      positions: [0, 0, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0, 0.5, 0.5, 1],
      // Sheet (0, 1, 2) + (0, 2, 3) across edge 0–2, fin (0, 2, 4) on the same edge.
      indices: [0, 1, 2, 0, 2, 3, 0, 2, 4],
    };
    const result = cutNonManifold(m);
    expect(result.nonManifoldEdgesBefore).toBe(1);
    expect(result.nonManifoldEdgesAfter).toBe(0);
    expect(result.nonManifoldVerticesAfter).toBe(0);
    expect(result.addedVertices).toBe(2);
    // The two sheet triangles still share edge 0–2; the fin uses copies.
    expect(result.mesh.indices.slice(0, 6)).toEqual([0, 1, 2, 0, 2, 3]);
    expect(result.mesh.indices.slice(6, 8).every((v) => v >= 5)).toBe(true);
  });
  it('separates triangles that meet only at a vertex', () => {
    const m: TestMesh = {
      positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, -1, 0, 0, 0, -1, 0],
      indices: [0, 1, 2, 0, 3, 4],
    };
    expect(stats(m).nonManifoldVertices).toBe(1);
    const result = cutNonManifold(m);
    expect(result.addedVertices).toBe(1);
    expect(stats(result.mesh).nonManifoldVertices).toBe(0);
  });
  it('leaves a manifold mesh unchanged', () => {
    const s = sphere(8, 12),
      result = cutNonManifold(s);
    expect(result.mesh.indices).toEqual(s.indices);
    expect(result.addedVertices).toBe(0);
  });
  it('reports spots and leaves the chosen ones unchanged', () => {
    // Spot 0: a fin on edge 0–2 of a sheet. Spot 1: two triangles meeting at vertex 5 only.
    const fin: TestMesh = {
        positions: [0, 0, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0, 0.5, 0.5, 1],
        indices: [0, 1, 2, 0, 2, 3, 0, 2, 4],
      },
      bow = moved(
        {
          positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, -1, 0, 0, 0, -1, 0],
          indices: [0, 1, 2, 0, 3, 4],
        },
        5,
        0,
        0
      ),
      m = merge(fin, bow),
      all = cutNonManifold(m);
    expect(all.spots.map((s) => [s.edges, s.vertices, s.status])).toEqual([
      [1, 2, 'cut'],
      [0, 1, 'cut'],
    ]);
    expect(all.spots[0].center).toEqual([0.5, 0.5, 0]);
    expect(all.spots[1].center).toEqual([5, 0, 0]);
    expect(all.nonManifoldEdgesAfter + all.nonManifoldVerticesAfter).toBe(0);
    // Leaving the fin: only the pinch vertex is copied; the fin edge stays non-manifold.
    const keepFin = cutNonManifold(m, [0]);
    expect(keepFin.spots.map((s) => s.status)).toEqual(['left', 'cut']);
    expect(keepFin.addedVertices).toBe(1);
    expect(keepFin.mesh.indices.slice(0, 9)).toEqual(fin.indices);
    expect(keepFin.nonManifoldEdgesAfter).toBe(1);
    // Leaving both returns the input; an empty list matches the default.
    const none = cutNonManifold(m, [0, 1]);
    expect(none.mesh.indices).toEqual(m.indices);
    expect(none.addedVertices).toBe(0);
    expect(cutNonManifold(m, []).mesh).toEqual(all.mesh);
    expect(cutNonManifold(m, [7]).mesh).toEqual(all.mesh);
  });
  it('splits by fans only where the pairing separates them', () => {
    const g = grid(3),
      table = buildEdgeTable(g.indices, g.positions.length / 3),
      twin = manifoldTwins(g.indices, table);
    expect(splitFans(g, twin).added).toBe(0);
  });
});

describe('orientation', () => {
  it('restores consistent winding with the area-majority orientation of an open sheet', () => {
    const g = grid(4),
      indices = g.indices.slice();
    for (const t of [1, 4, 9])
      [indices[t * 3 + 1], indices[t * 3 + 2]] = [indices[t * 3 + 2], indices[t * 3 + 1]];
    const before = stats({ positions: g.positions, indices });
    expect(before.inconsistentEdges).toBeGreaterThan(0);
    const result = orientMesh({ positions: g.positions, indices }, false);
    expect(result.flippedTriangles).toBe(3);
    expect(result.mesh.indices).toEqual(g.indices);
    expect(stats(result.mesh).inconsistentEdges).toBe(0);
    expect(orientMesh({ positions: g.positions, indices }, true).flippedTriangles).toBe(
      g.indices.length / 3 - 3
    );
  });
  it('turns an inward closed sphere outward', () => {
    const s = sphere(10, 16),
      inward = s.indices.map((v, i) =>
        i % 3 === 1 ? s.indices[i + 1] : i % 3 === 2 ? s.indices[i - 1] : v
      );
    expect(signedVolume({ positions: s.positions, indices: inward })).toBeLessThan(0);
    const result = orientMesh({ positions: s.positions, indices: inward }, false);
    expect(result.closedPieces).toBe(1);
    expect(signedVolume(result.mesh)).toBeGreaterThan(0);
  });
  it('cuts a Möbius strip open along conflicting edges', () => {
    const n = 24,
      positions: number[] = [],
      indices: number[] = [];
    for (let i = 0; i < n; i++) {
      const u = (i / n) * 2 * Math.PI;
      for (const w of [-0.2, 0.2]) {
        const r = 1 + w * Math.cos(u / 2);
        positions.push(r * Math.cos(u), r * Math.sin(u), w * Math.sin(u / 2));
      }
    }
    for (let i = 0; i < n; i++) {
      const a = 2 * i,
        b = 2 * i + 1,
        // The last strip joins with a half twist.
        c = i + 1 < n ? 2 * (i + 1) : 1,
        d = i + 1 < n ? 2 * (i + 1) + 1 : 0;
      indices.push(a, c, d, a, d, b);
    }
    const before = stats({ positions, indices });
    expect(before.inconsistentEdges).toBeGreaterThan(0);
    const result = orientMesh({ positions, indices }, false),
      after = stats(result.mesh);
    expect(result.conflictEdges).toBeGreaterThan(0);
    expect(result.addedVertices).toBeGreaterThan(0);
    expect(after.inconsistentEdges).toBe(0);
    expect(after.boundaryEdges).toBe(before.boundaryEdges + 2 * result.conflictEdges);
  });
});

describe('small components', () => {
  it('removes pieces below the area fraction and always keeps the largest', () => {
    const big = sphere(10, 16),
      speck = moved({ positions: [0, 0, 0, 0.01, 0, 0, 0, 0.01, 0], indices: [0, 1, 2] }, 5, 0, 0),
      result = removeSmallComponents(merge(big, speck), 0.01);
    expect(result.removedComponents).toBe(1);
    expect(result.removedTriangles).toBe(1);
    expect(result.removedAreaM2).toBeCloseTo(0.00005, 12);
    expect(result.mesh.indices.length).toBe(big.indices.length);
    expect(removeSmallComponents(big, 1).removedComponents).toBe(0);
  });
  it('reports pieces and applies per-piece choices, keep first', () => {
    const big = sphere(10, 16),
      speck = moved({ positions: [0, 0, 0, 0.01, 0, 0, 0, 0.01, 0], indices: [0, 1, 2] }, 5, 0, 0),
      sheet = moved(grid(2, 0.4), -5, 0, 0),
      m = merge(big, speck, sheet),
      auto = removeSmallComponents(m, 0.01);
    expect(auto.pieces.map((p) => [p.triangles, p.largest, p.small, p.status])).toEqual([
      [big.indices.length / 3, true, false, 'kept'],
      [1, false, true, 'removed'],
      [8, false, false, 'kept'],
    ]);
    expect(auto.pieces[1].center[0]).toBeCloseTo(5 + 0.01 / 3, 12);
    expect(auto.pieces[1].areaM2).toBeCloseTo(0.00005, 12);
    // Keep the speck, remove the sheet; the largest piece cannot be removed.
    const chosen = removeSmallComponents(m, 0.01, { remove: [0, 1, 2], keep: [1] });
    expect(chosen.pieces.map((p) => p.status)).toEqual(['kept', 'kept', 'removed']);
    expect(chosen.removedTriangles).toBe(8);
    expect(chosen.mesh.indices.length / 3).toBe(big.indices.length / 3 + 1);
    expect(removeSmallComponents(m, 0.01, {}).mesh).toEqual(auto.mesh);
  });
});

describe('self-intersection repair', () => {
  // Two parallel sheets 0.1 apart; one top vertex is pushed down through the bottom sheet.
  function spiked(): TestMesh {
    const bottom = grid(10, 1),
      top = moved(grid(10, 1), 0, 0, 0.1);
    const centre = 5 * 11 + 5;
    top.positions[centre * 3 + 2] = -0.05;
    return merge(bottom, top);
  }
  it('removes each region with a margin, refills it and leaves no intersections', () => {
    const m = spiked(),
      before = selfIntersections(m.positions, m.indices);
    expect(before.pairCount).toBeGreaterThan(0);
    const result = repairSelfIntersections(m, { marginRings: 1, skip: [] });
    expect(result.pairsBefore).toBe(before.pairCount);
    expect(result.regions.length).toBe(2);
    expect(result.regions.map((r) => r.status)).toEqual(['repaired', 'repaired']);
    expect(result.pairsAfter).toBe(0);
    const s = stats(result.mesh);
    expect(s.nonManifoldEdges + s.inconsistentEdges + s.degenerateTriangles).toBe(0);
    // Only the two outer squares remain as boundary.
    expect(s.boundaryEdges).toBe(80);
  });
  it('honours skipped regions and reverts a patch that still meets the other sheet', () => {
    // Region 0 is in the bottom sheet (smaller triangle numbers), region 1 holds the spike.
    const m = spiked(),
      keepBottom = repairSelfIntersections(m, { marginRings: 1, skip: [0] });
    expect(keepBottom.regions.map((r) => r.status)).toEqual(['skipped', 'repaired']);
    expect(keepBottom.pairsAfter).toBe(0);
    const keepSpike = repairSelfIntersections(m, { marginRings: 1, skip: [1] });
    expect(keepSpike.regions.map((r) => r.status)).toEqual(['reverted', 'skipped']);
    expect(keepSpike.pairsAfter).toBe(keepSpike.pairsBefore);
    expect(keepSpike.mesh.indices.length).toBe(m.indices.length);
  });
  it('restores regions whose hole reaches an existing boundary', () => {
    const m = spiked(),
      result = repairSelfIntersections(m, { marginRings: 6, skip: [] });
    expect(result.regions.every((r) => r.status === 'unfilled')).toBe(true);
    expect(result.mesh.indices.length).toBe(m.indices.length);
  });
});

describe('edge counts used by the tests', () => {
  it('count manifold edges of a sphere as two-sided', () => {
    const s = sphere(6, 8),
      table = buildEdgeTable(s.indices, s.positions.length / 3);
    for (let e = 0; e < table.a.length; e++) expect(edgeCount(table, e)).toBe(2);
  });
});
