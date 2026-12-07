/**
 * Stable counting sort of `items` by the integer key `key[item]` in [0, range).
 * Linear in items + range; equal keys keep their input order, so repeated
 * passes form a deterministic least-significant-key-first radix sort.
 */
export function countingSort(
  items: Uint32Array,
  key: ArrayLike<number>,
  range: number
): Uint32Array {
  const counts = new Uint32Array(range + 1);
  for (let i = 0; i < items.length; i++) counts[key[items[i]] + 1]++;
  for (let k = 0; k < range; k++) counts[k + 1] += counts[k];
  const sorted = new Uint32Array(items.length);
  for (let i = 0; i < items.length; i++) sorted[counts[key[items[i]]]++] = items[i];
  return sorted;
}

/** Compressed rows: members of row r are `items[start[r] .. start[r + 1])`, in input order. */
export interface Csr {
  start: Uint32Array;
  items: Uint32Array;
}
export function buildCsr(
  rows: number,
  entries: number,
  forEach: (emit: (row: number, item: number) => void) => void
): Csr {
  const start = new Uint32Array(rows + 1);
  forEach((row) => start[row + 1]++);
  for (let r = 0; r < rows; r++) start[r + 1] += start[r];
  const cursor = start.slice(0, rows),
    items = new Uint32Array(entries);
  forEach((row, item) => (items[cursor[row]++] = item));
  return { start, items };
}

/** Union-find with path halving; `find` and `union` are iterative and allocation-free. */
export class DisjointSets {
  readonly parent: Int32Array;
  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }
  find(a: number): number {
    const parent = this.parent;
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]];
      a = parent[a];
    }
    return a;
  }
  /** Joins two sets; the smaller root survives so labels stay deterministic. */
  union(a: number, b: number): boolean {
    const x = this.find(a),
      y = this.find(b);
    if (x === y) return false;
    if (x < y) this.parent[y] = x;
    else this.parent[x] = y;
    return true;
  }
}
