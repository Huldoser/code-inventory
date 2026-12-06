import { handleItem, onReady } from './handlers';

export const readyHandlers = [onReady];

export function run(items: string[]): string[] {
  return items.map(handleItem);
}

run(['a', 'b']);
