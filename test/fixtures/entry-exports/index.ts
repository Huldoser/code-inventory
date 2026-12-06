export { publicApi, Client } from './api';
export type { Config } from './types';
export { Status } from './types';

export interface Options {
  verbose: boolean;
}

export const version = '1.0.0';

export function directEntry(): string {
  return directHelper();
}

function directHelper(): string {
  return 'ok';
}

function unusedInEntry(): void {
  void 0;
}
