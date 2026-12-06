export function leaf(): number {
  return 42;
}

export function helper(): number {
  return 1;
}

export class Worker {
  constructor() {
    helper();
  }

  run(): number {
    return leaf();
  }
}

export function Widget(): unknown {
  const worker = new Worker();
  return worker.run();
}

export function Screen(): unknown {
  return <Widget />;
}

export function readOnlyHolder(): unknown {
  const ref = leaf;
  type LeafFn = typeof leaf;
  const typed: LeafFn | null = null;
  void typed;
  return ref;
}

export function ping(n: number): number {
  if (n <= 0) return pong(n);
  return ping(n - 1);
}

export function pong(n: number): number {
  if (n < 0) return ping(0);
  return leaf();
}

export function cycleA(): void {
  cycleB();
}

export function cycleB(): void {
  cycleA();
}
