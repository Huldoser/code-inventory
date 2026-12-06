import { formatValue } from './internal';

export function publicApi(input: string): string {
  return formatValue(input);
}

export function internalExportOnly(): void {
  extraHelper();
}

function extraHelper(): void {
  void 0;
}

export class Client {
  constructor() {
    initClient();
  }

  run(): string {
    return runHelper();
  }
}

function initClient(): void {
  void 0;
}

function runHelper(): string {
  return 'ran';
}

function unusedApiHelper(): void {
  void 0;
}
