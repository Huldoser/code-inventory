import { formatLabel } from './helper';

export function Badge(): null {
  return null;
}

export const UI = {
  Tag(): null {
    return null;
  },
};

export function Card(props: { label: string; children?: unknown }): unknown {
  formatLabel(props.label);
  return <Badge />;
}

export function UnusedComponent(): null {
  return null;
}

export class Modal {
  render(): null {
    return null;
  }
}
