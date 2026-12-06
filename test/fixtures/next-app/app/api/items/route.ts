import { listItems } from '../../../lib/data';

export function GET(): string[] {
  return listItems();
}

export function routeHelper(): string {
  return 'unused';
}
