// Tarjan's strongly connected components, iterative so deep graphs cannot overflow the call stack.

/**
 * @param nodes       every node id
 * @param successors  outgoing neighbours of a node (ids not in `nodes` are ignored)
 * @returns components in reverse topological order (Tarjan's natural order), each sorted by id
 */
export function stronglyConnectedComponents(
  nodes: readonly string[],
  successors: (id: string) => readonly string[],
): string[][] {
  const known = new Set(nodes);
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;

  for (const root of nodes) {
    if (index.has(root)) continue;
    // Each frame: the node and an iterator position over its successors.
    const frames: { id: string; next: readonly string[]; i: number }[] = [];
    const open = (id: string) => {
      index.set(id, counter);
      lowlink.set(id, counter);
      counter++;
      stack.push(id);
      onStack.add(id);
      frames.push({ id, next: successors(id).filter((s) => known.has(s)), i: 0 });
    };
    open(root);

    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      if (frame.i < frame.next.length) {
        const w = frame.next[frame.i++]!;
        if (!index.has(w)) {
          open(w);
        } else if (onStack.has(w)) {
          lowlink.set(frame.id, Math.min(lowlink.get(frame.id)!, index.get(w)!));
        }
        continue;
      }
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent) lowlink.set(parent.id, Math.min(lowlink.get(parent.id)!, lowlink.get(frame.id)!));
      if (lowlink.get(frame.id) === index.get(frame.id)) {
        const component: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          component.push(w);
        } while (w !== frame.id);
        components.push(component.sort());
      }
    }
  }
  return components;
}

/**
 * One shortest cycle through `start` that stays inside `members` (BFS), as a closed path
 * [start, ..., start]. Used to explain a component: "A -> B -> C -> A".
 */
export function shortestCycle(
  start: string,
  members: ReadonlySet<string>,
  successors: (id: string) => readonly string[],
): string[] | null {
  const previous = new Map<string, string>();
  const queue = [start];
  for (let head = 0; head < queue.length; head++) {
    const v = queue[head]!;
    for (const w of [...successors(v)].sort()) {
      if (!members.has(w)) continue;
      if (w === start) {
        const path = [start];
        for (let x: string | undefined = v; x !== undefined && x !== start; x = previous.get(x)) path.splice(1, 0, x);
        path.push(start);
        return path;
      }
      if (!previous.has(w)) {
        previous.set(w, v);
        queue.push(w);
      }
    }
  }
  return null;
}
