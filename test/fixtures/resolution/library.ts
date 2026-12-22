/** Declarations whose uses are hard to resolve: members reached through properties, contracts and aliases. */
export class App {
  request = (input: string): string => input;
  get header(): (name: string) => void {
    return (name) => void name;
  }
  plain(): number {
    return 2;
  }
}

export interface Store {
  load(): number;
}

export class DatabaseStore implements Store {
  load(): number {
    return 1;
  }
}

export const api = {
  list: (): number => 1,
  get(): number {
    return 2;
  },
};

export abstract class Base {
  constructor(readonly size: number) {}
  abstract run(): void;
  start(): void {
    this.run();
  }
  hook(): void {}
}

export class Child extends Base {
  run(): void {}
  override hook(): void {
    super.hook();
  }
}

export class Leaf extends Child {
  constructor() {
    super(1);
  }
  override run(): void {}
}

export class Box {
  #value = 1;
  get value(): number {
    return this.#value;
  }
  set value(next: number) {
    this.#value = next;
  }
}

export default function build(): number {
  return 1;
}
