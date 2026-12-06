export function helper(value: string): string {
  return value.toUpperCase();
}

export function handleItem(item: string): string {
  return helper(item);
}

export function onReady(): string {
  return 'ready';
}

export function deadFn(): number {
  return 0;
}

export function onlyReadFromDead(): string {
  return 'never';
}

export function unreachedReader(): (() => string)[] {
  return [onlyReadFromDead];
}
