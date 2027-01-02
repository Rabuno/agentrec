import type { AgentEvent, AgentTrace } from './core/types.js';
import { isPlainObject, matchesPath } from './core/pathMatch.js';

export type TraceDiff = {
  equal: boolean;
  differences: string[];
};

export type DiffOptions = {
  /** Dotted paths to ignore, e.g. runId, startedAt, events.*.timestamp. */
  ignorePaths?: string[];
  compareEventData?: boolean;
};

const DEFAULT_IGNORE_PATHS = ['runId', 'startedAt', 'finishedAt', 'durationMs', 'events.*.id', 'events.*.timestamp'];

export function diffTraces(a: AgentTrace, b: AgentTrace, options: DiffOptions = {}): TraceDiff {
  const differences: string[] = [];
  const ignorePaths = [...DEFAULT_IGNORE_PATHS, ...(options.ignorePaths ?? [])];
  const compareEventData = options.compareEventData ?? true;

  if (a.status !== b.status) differences.push(`status changed: ${a.status} -> ${b.status}`);

  const outputDifferences = compareValues(a.output, b.output, 'output', ignorePaths);
  if (outputDifferences.length > 0) differences.push('final output changed', ...outputDifferences);

  differences.push(...compareEvents(a.events, b.events, ignorePaths, compareEventData));

  differences.push(...compareValues(a.metadata, b.metadata, 'metadata', ignorePaths));
  differences.push(...compareValues(a.input, b.input, 'input', ignorePaths));

  return { equal: differences.length === 0, differences: unique(differences) };
}

function compareEvents(a: AgentEvent[], b: AgentEvent[], ignorePaths: string[], compareEventData: boolean): string[] {
  const differences: string[] = [];

  if (a.length !== b.length) {
    differences.push(`event count changed: ${a.length} -> ${b.length}`);
  }

  const aToolCalls = a.filter((event) => event.type === 'tool.call').map((event) => event.name);
  const bToolCalls = b.filter((event) => event.type === 'tool.call').map((event) => event.name);
  if (!deepEqual(aToolCalls, bToolCalls)) {
    differences.push(`tool call sequence changed: ${aToolCalls.join(',')} -> ${bToolCalls.join(',')}`);
  }

  const eventLimit = Math.min(a.length, b.length);
  for (let index = 0; index < eventLimit; index++) {
    const left = a[index];
    const right = b[index];

    if (left.type !== right.type) differences.push(`events.${index}.type changed: ${left.type} -> ${right.type}`);
    if (left.name !== right.name) differences.push(`events.${index}.name changed: ${left.name ?? ''} -> ${right.name ?? ''}`);

    if (compareEventData) {
      differences.push(...compareValues(left.data, right.data, `events.${index}.data`, ignorePaths));
    }
  }

  return differences;
}

function compareValues(left: unknown, right: unknown, path: string, ignorePaths: string[]): string[] {
  if (matchesPath(path, ignorePaths) || deepEqual(left, right)) return [];

  const leftChildren = comparableChildren(left, right);
  const rightChildren = comparableChildren(right, left);
  if (leftChildren && rightChildren) {
    const keys = new Set([...leftChildren.keys(), ...rightChildren.keys()]);
    return [...keys].flatMap((key) => compareValues(leftChildren.get(key), rightChildren.get(key), `${path}.${key}`, ignorePaths));
  }

  return [`${path} changed: ${stableStringify(left)} -> ${stableStringify(right)}`];
}

function comparableChildren(value: unknown, other: unknown): Map<string, unknown> | undefined {
  if (value === undefined) return childrenOf(other)?.size ? new Map() : undefined;
  if (other !== undefined && Array.isArray(value) !== Array.isArray(other)) return undefined;
  return childrenOf(value);
}

function childrenOf(value: unknown): Map<string, unknown> | undefined {
  if (Array.isArray(value)) return new Map(Object.entries(value.map((item) => item ?? null)));
  if (isPlainObject(value)) return new Map(Object.entries(value).filter(([, child]) => child !== undefined));
  return undefined;
}

function deepEqual(left: unknown, right: unknown) {
  return stableStringify(left) === stableStringify(right);
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}

function unique(values: string[]) {
  return [...new Set(values)];
}
