import { checkAuth } from './lib/data';

export function middleware(): boolean {
  return checkAuth();
}
