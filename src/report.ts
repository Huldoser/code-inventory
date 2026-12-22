import { analysisLine, blockingDiagnostics, diagnosticCounts, isBlockingDiagnostic } from './diagnostics.ts';
import type { CallGraph } from './call-graph.ts';
import type { Reachability } from './reachability.ts';
import { findings, isAnonymous } from './query.ts';
import type { CodeSymbol, Diagnostic, Inventory, Usage } from './model.ts';

/** Render a concise scan summary, including limitations affecting its findings. */
export function summary(inventory: Inventory): string {
  const analyzed = inventory.files.filter((file) => file.status === 'analyzed').length;
  const calls = inventory.references.filter((reference) => reference.kind === 'call' && !reference.dispatch).length;
  const possible = inventory.references.filter((reference) => reference.dispatch && reference.kind !== 'read').length;
  const anonymous = inventory.symbols.filter(isAnonymous).length;
  const external = inventory.symbols.filter((symbol) => symbol.externalContract).length;
  const candidates = findings(inventory);
  return (
    [
      `Code inventory: ${analyzed} analyzed files, ${inventory.symbols.length} symbols` +
        (anonymous ? ` (${anonymous} anonymous functions)` : ''),
      `${inventory.references.length} references, ${calls} direct call sites` +
        (possible ? `, ${possible} possible through interfaces or overrides` : ''),
      `${candidates.filter((finding) => finding.kind === 'no-references-found').length} symbols with no references found` +
        (external ? ` (${external} members required by external types not counted)` : ''),
      `${candidates.filter((finding) => finding.kind === 'exported-without-local-usage').length} exports without local usage`,
      analysisLine(inventory),
      ...Object.entries(diagnosticCounts(inventory.diagnostics)).map(([code, count]) => `  ${code}: ${count}`),
      'Static evidence only; no-reference findings are not proof of dead code.',
    ].join('\n') + '\n'
  );
}

/** Render one symbol's usages with source locations and reference kinds. */
export function usageText(usage: Usage): string {
  return (
    [
      `${usage.symbol.name} (${usage.symbol.id})`,
      `${usage.counts.references} references; ${usage.counts.directCallSites} direct call sites; ${usage.counts.possibleCallSites ? `${usage.counts.possibleCallSites} possible call sites; ` : ''}${usage.counts.distinctCallers} distinct callers`,
      ...usage.references.map(
        (reference) =>
          `${reference.location.file}:${reference.location.line}:${reference.location.column} ${reference.dispatch ? `${reference.dispatch} ` : ''}${reference.kind} [${reference.scope}]`,
      ),
    ].join('\n') + '\n'
  );
}

/** Escape source-controlled content before inserting it into Markdown. */
export function escapeMarkdown(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '&#124;')
    .replaceAll('`', '&#96;')
    .replaceAll('\n', ' ');
}

/** Generate a standalone report from the same snapshot used by library queries. */
export function markdown(inventory: Inventory): string {
  const counts = new Map<string, { references: number; calls: number }>();
  for (const { targetId, kind, dispatch } of inventory.references) {
    const count = counts.get(targetId) ?? { references: 0, calls: 0 };
    count.references++;
    if (kind === 'call' && !dispatch) count.calls++;
    counts.set(targetId, count);
  }
  const byId = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const rows = inventory.symbols.map((symbol) => {
    const { references, calls } = counts.get(symbol.id) ?? { references: 0, calls: 0 };
    return `| ${escapeMarkdown(symbol.name)} | ${symbol.kind} | ${escapeMarkdown(symbol.location.file)}:${symbol.location.line} | ${references} | ${calls} | ${symbol.scope} |`;
  });
  const candidates = findings(inventory).map((finding) => {
    const symbol = byId.get(finding.symbolId)!;
    return `- ${escapeMarkdown(symbol.name)} (${escapeMarkdown(symbol.location.file)}:${symbol.location.line}): ${finding.message}${finding.uncertainty ? ' Analysis has unresolved evidence.' : ''}`;
  });
  return [
    '# Code inventory',
    '',
    `Snapshot: ${inventory.snapshotId}`,
    '',
    '```text',
    summary(inventory).trimEnd(),
    '```',
    '',
    '## Symbols',
    '',
    '| Symbol | Kind | Location | References | Direct calls | Scope |',
    '| --- | --- | --- | ---: | ---: | --- |',
    ...rows,
    '',
    '## Findings',
    '',
    ...(candidates.length ? candidates : ['No absent-reference findings.']),
    '',
    '## Diagnostics',
    '',
    ...(inventory.diagnostics.length ? inventory.diagnostics.map(diagnosticMarkdown) : ['No diagnostics.']),
    '',
    '## Analysis boundaries',
    '',
    ...inventory.limitations.map((limitation) => `- ${limitation}`),
    '',
  ].join('\n');
}

function diagnosticMarkdown({ code, location, message }: Diagnostic): string {
  const at = location ? ` at ${escapeMarkdown(location.file)}:${location.line}` : '';
  return `- ${escapeMarkdown(code)}${at}: ${escapeMarkdown(message)}`;
}

/** List the diagnostics that break a scan and count the rest, which can number thousands in a healthy project. */
export function diagnosticsMarkdown(diagnostics: Inventory['diagnostics']): string[] {
  if (!diagnostics.length) return ['No diagnostics.'];
  const other = diagnostics.filter((diagnostic) => !isBlockingDiagnostic(diagnostic.code));
  return [
    ...blockingDiagnostics(diagnostics).map(diagnosticMarkdown),
    ...Object.entries(diagnosticCounts(other)).map(([code, count]) => `- ${escapeMarkdown(code)}: ${count}`),
  ];
}

/** Display candidate declarations and expose each reached edge with its source location in Markdown. */
export function reachabilityText(report: Reachability, detailed: boolean): string {
  const missing = report.declarations.filter((symbol) => symbol.status === 'no-known-path');
  const indirect = report.indirectlyReferenced ?? [];
  const indirectIds = new Set(indirect.map((symbol) => symbol.id));
  const unreferenced = missing.filter((symbol) => !indirectIds.has(symbol.id) && !isAnonymous(symbol));
  const anonymous = missing.filter((symbol) => !indirectIds.has(symbol.id) && isAnonymous(symbol)).length;
  const details = [
    ...(anonymous ? [`${anonymous} anonymous`] : []),
    ...(indirect.length ? [`${indirect.length} referenced via read from reached code`] : []),
  ];
  const countsLine =
    report.declarations.length -
    missing.length +
    ' reachable declarations, ' +
    missing.length +
    ' with no known path' +
    (details.length ? ` (${details.join(', ')})` : '');
  const lines = [
    ...(report.entries.length ? ['Entry files: ' + report.entries.join(', ')] : []),
    ...(report.entryOrigins ?? []).map((origin) => origin.file + ' from ' + origin.manifest + ' ' + origin.field),
    ...(report.entrySymbols?.length ? ['Assumed invocations: ' + report.entrySymbols.join(', ')] : []),
    countsLine,
    analysisLine(report),
  ];
  if (detailed) {
    lines.unshift('# Entry-point reachability', '');
    lines.push('', '## Paths', '');
    for (const node of report.reached) {
      const step = node.via;
      lines.push(
        step
          ? '- ' +
              escapeMarkdown(step.from) +
              ' → ' +
              escapeMarkdown(node.id) +
              ' (' +
              (step.dispatch ? 'possible ' : '') +
              step.kind +
              ' at ' +
              escapeMarkdown(step.location.file) +
              ':' +
              step.location.line +
              ')'
          : '- Entry ' + escapeMarkdown(node.id),
      );
    }
    if (indirect.length) {
      lines.push('', '## Referenced via read from reached code', '');
      for (const symbol of indirect) {
        const sites = symbol.references
          .map((ref) => `${escapeMarkdown(ref.from)} at ${escapeMarkdown(ref.location.file)}:${ref.location.line}`)
          .join(', ');
        lines.push(
          `- ${escapeMarkdown(symbol.name)} at ${escapeMarkdown(symbol.location.file)}:${symbol.location.line} (read from ${sites})`,
        );
      }
    }
    lines.push('', '## Declarations with no known path', '');
    for (const symbol of unreferenced) {
      const line = symbol.name + ' at ' + symbol.location.file + ':' + symbol.location.line;
      lines.push('- ' + escapeMarkdown(line));
    }
    if (report.unreachedFiles?.length) {
      lines.push('', '## Unreached files', '');
      for (const file of report.unreachedFiles) {
        lines.push('- ' + escapeMarkdown(file));
      }
    }
  } else {
    if (indirect.length) {
      lines.push('', 'Referenced via read from reached code:');
      for (const symbol of indirect) {
        const sites = symbol.references
          .map((ref) => `${ref.from} at ${ref.location.file}:${ref.location.line}`)
          .join(', ');
        lines.push(`- ${symbol.name} at ${symbol.location.file}:${symbol.location.line} (read from ${sites})`);
      }
      if (unreferenced.length) lines.push('', 'No known path:');
    }
    for (const symbol of unreferenced) {
      const line = symbol.name + ' at ' + symbol.location.file + ':' + symbol.location.line;
      lines.push('- ' + line);
    }
    if (report.unreachedFiles?.length) {
      lines.push('', `Unreached files (${report.unreachedFiles.length}):`);
      for (const file of report.unreachedFiles) {
        lines.push('- ' + file);
      }
    }
  }
  return [...lines, '', ...report.limitations].join('\n') + '\n';
}

/** Render one shortest path from selected entries to a target declaration. */
export function entryPathText(
  report: Pick<Reachability, 'completeness' | 'diagnostics'>,
  target: CodeSymbol,
  path: Reachability['reached'] | null,
): string {
  const lines = [`${target.name} (${target.id})`];
  if (path) {
    for (const node of path) {
      lines.push(
        node.via
          ? `→ ${node.id} (${node.via.dispatch ? `${node.via.dispatch} ` : ''}${node.via.kind} at ${node.via.location.file}:${node.via.location.line}:${node.via.location.column})`
          : `Entry ${node.id}`,
      );
    }
  } else {
    lines.push('No known path from the selected entries.');
  }
  lines.push(analysisLine(report));
  return lines.join('\n') + '\n';
}

/** Render a transitive callers or callees report with depth-indented nodes and edge locations. */
export function callGraphText(report: CallGraph, inventory?: Inventory): string {
  const byId = new Map<string, CodeSymbol>(
    inventory ? inventory.symbols.map((symbol) => [symbol.id, symbol]) : [[report.target.id, report.target]],
  );
  if (!inventory) {
    for (const node of report.nodes) {
      if (node.symbol) byId.set(node.id, node.symbol);
    }
  }
  const count = report.nodes.length;
  const noun =
    report.direction === 'callers' ? (count === 1 ? 'caller' : 'callers') : count === 1 ? 'callee' : 'callees';
  const limit =
    report.maxDepth === null ? '' : ` (max depth ${report.maxDepth}${report.truncated ? '; truncated' : ''})`;
  const lines = [`${report.target.name} (${report.target.id})`, `${count} transitive ${noun}${limit}`];
  for (const node of report.nodes) {
    const indent = '  '.repeat(node.depth);
    let label = node.id;
    if (node.symbol) {
      const container = node.symbol.containerId ? byId.get(node.symbol.containerId) : undefined;
      const name = container ? `${container.name}.${node.symbol.name}` : node.symbol.name;
      label = `${name} (${node.id})`;
    }
    const at = node.via.location;
    lines.push(
      `${indent}[${node.depth}] ${label} [${node.scope}] ${node.via.dispatch ? `${node.via.dispatch} ` : ''}${node.via.kind} at ${at.file}:${at.line}:${at.column}`,
    );
  }
  lines.push(analysisLine(report));
  return lines.join('\n') + '\n';
}
