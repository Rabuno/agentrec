import { describe, expect, it } from 'vitest';
import { TRACE_SCHEMA_VERSION, type AgentTrace } from '../src/core/types.js';
import { diffTraces } from '../src/diff.js';
import { ReplayStore } from '../src/replay.js';

const timestamp = new Date().toISOString();

const trace: AgentTrace = {
  schemaVersion: TRACE_SCHEMA_VERSION,
  runId: 'run_1',
  status: 'completed',
  startedAt: timestamp,
  output: { answer: 'a' },
  events: [
    { id: 'e1', type: 'tool.result', name: 'search', timestamp, data: { result: 'ok' } },
    { id: 'e2', type: 'llm.response', name: 'llm', timestamp, data: { text: 'answer' } },
  ],
};

describe('diff/replay', () => {
  it('detects output changes', () => {
    expect(diffTraces(trace, { ...trace, output: { answer: 'b' } }).differences).toContain('final output changed');
  });

  it('uses stable object ordering and ignores volatile trace fields by default', () => {
    const left = { ...trace, output: { a: 1, b: 2 } };
    const right = {
      ...trace,
      runId: 'run_2',
      startedAt: new Date(Date.now() + 1000).toISOString(),
      output: { b: 2, a: 1 },
      events: trace.events.map((event, index) => ({ ...event, id: `changed_${index}`, timestamp: new Date().toISOString() })),
    };

    expect(diffTraces(left, right).equal).toBe(true);
  });

  it('reports nested event data changes with useful paths', () => {
    const changed = {
      ...trace,
      events: [{ ...trace.events[0], data: { result: 'changed' } }, trace.events[1]],
    };

    expect(diffTraces(trace, changed).differences).toContain('events.0.data.result changed: "ok" -> "changed"');
  });

  it('reports a changed run status', () => {
    expect(diffTraces(trace, { ...trace, status: 'failed' }).differences).toEqual(['status changed: completed -> failed']);
  });

  it('reports a changed event count and tool call sequence', () => {
    const call = { id: 'e3', type: 'tool.call', name: 'search', timestamp } as const;

    expect(diffTraces(trace, { ...trace, events: [...trace.events, call] }).differences).toEqual([
      'event count changed: 2 -> 3',
      'tool call sequence changed:  -> search',
    ]);
  });

  it('reports a changed event type and name', () => {
    const [first, second] = trace.events;
    const { name: _name, ...unnamed } = second;

    expect(
      diffTraces(trace, { ...trace, events: [{ ...first, type: 'agent.step', name: 'plan' }, unnamed] }).differences,
    ).toEqual(['events.0.type changed: tool.result -> agent.step', 'events.0.name changed: search -> plan', 'events.1.name changed: llm -> ']);
    expect(diffTraces({ ...trace, events: [unnamed] }, { ...trace, events: [second] }).differences).toEqual([
      'events.0.name changed:  -> llm',
    ]);
  });

  it('respects diff options for ignored paths and event data comparison', () => {
    const changed = {
      ...trace,
      metadata: { requestId: 'changed' },
      events: [{ ...trace.events[0], data: { result: 'changed' } }, trace.events[1]],
    };

    expect(diffTraces(trace, changed, { compareEventData: false, ignorePaths: ['metadata.requestId'] }).equal).toBe(true);
  });

  it.each([
    ['empty object', {}, '{}'],
    ['empty array', [], '[]'],
    ['null', null, 'null'],
    ['missing', undefined, 'undefined'],
    ['empty string', '', '""'],
    ['zero', 0, '0'],
  ] as const)('tells %s apart from every other blank value', (_label, value, printed) => {
    const blanks = [[{}, '{}'], [[], '[]'], [null, 'null'], [undefined, 'undefined'], ['', '""'], [0, '0']] as const;
    const withValue = (blank: unknown): AgentTrace => ({
      ...trace,
      input: blank,
      metadata: { nested: { value: blank } },
      events: [{ ...trace.events[0], data: { value: blank, list: [{ value: blank }] } }],
    });

    for (const [other, otherPrinted] of blanks) {
      const differences = diffTraces(withValue(value), withValue(other)).differences;
      const change = `changed: ${printed} -> ${otherPrinted}`;

      expect(differences.sort()).toEqual(
        printed === otherPrinted
          ? []
          : [
              `events.0.data.list.0.value ${change}`,
              `events.0.data.value ${change}`,
              `input ${change}`,
              `metadata.nested.value ${change}`,
            ],
      );
    }
  });

  it('treats an undefined value and a missing key as the same, as in a saved trace', () => {
    expect(diffTraces({ ...trace, metadata: { a: undefined } }, { ...trace, metadata: {} }).equal).toBe(true);
  });

  it('compares undefined inside containers the way a saved trace stores it', () => {
    const input = (value: unknown) => ({ ...trace, input: value });

    expect(diffTraces(input({ a: undefined }), input(undefined)).differences).toEqual(['input changed: {} -> undefined']);
    expect(diffTraces(input([undefined]), input([])).differences).toEqual(['input.0 changed: null -> undefined']);
    expect(diffTraces(input([undefined]), input([null])).equal).toBe(true);
  });

  it('keeps falsy array items apart', () => {
    const input = (value: unknown) => ({ ...trace, input: value });

    expect(diffTraces(input([0, '']), input([false, null])).differences).toEqual([
      'input.0 changed: 0 -> false',
      'input.1 changed: "" -> null',
    ]);
  });

  it('reports metadata and event data that go from missing to empty', () => {
    const { data: _data, ...withoutData } = trace.events[0];

    expect(
      diffTraces({ ...trace, events: [withoutData] }, { ...trace, metadata: {}, events: [{ ...withoutData, data: {} }] }).differences,
    ).toEqual(['events.0.data changed: undefined -> {}', 'metadata changed: undefined -> {}']);
  });

  it('reports an output that changes between empty and null with its path', () => {
    expect(diffTraces({ ...trace, output: {} }, { ...trace, output: null }).differences).toEqual([
      'final output changed',
      'output changed: {} -> null',
    ]);
  });

  it('shows both values when a filled container becomes another kind of value', () => {
    const input = (value: unknown) => ({ ...trace, input: { value } });

    expect(diffTraces(input({ a: 1 }), input(null)).differences).toEqual(['input.value changed: {"a":1} -> null']);
    expect(diffTraces(input([1]), input({ 0: 1 })).differences).toEqual(['input.value changed: [1] -> {"0":1}']);
  });

  it('lists each leaf when a filled container is added or removed', () => {
    const filled = { ...trace, input: { value: { a: 1, b: [2] } } };
    const without = { ...trace, input: {} };

    expect(diffTraces(filled, without).differences).toEqual([
      'input.value.a changed: 1 -> undefined',
      'input.value.b.0 changed: 2 -> undefined',
    ]);
    expect(diffTraces(without, filled).differences).toEqual([
      'input.value.a changed: undefined -> 1',
      'input.value.b.0 changed: undefined -> 2',
    ]);
  });

  it('ignores blank value changes on ignored paths', () => {
    const left = { ...trace, metadata: { requestId: null }, input: { items: [] } };
    const right = { ...trace, metadata: {}, input: {} };

    expect(diffTraces(left, right, { ignorePaths: ['metadata.requestId', 'input.items'] }).equal).toBe(true);
  });

  it.each(['constructor', 'toString', '__proto__'])('compares a key named %s like any other key', (key) => {
    const input = (json: string) => ({ ...trace, input: JSON.parse(json) });
    const filled = input(`{"${key}":{"at":1}}`);
    const empty = input(`{"${key}":{}}`);
    const without = input('{}');

    expect(diffTraces(filled, without).differences).toEqual([`input.${key}.at changed: 1 -> undefined`]);
    expect(diffTraces(without, filled).differences).toEqual([`input.${key}.at changed: undefined -> 1`]);
    expect(diffTraces(empty, without).differences).toEqual([`input.${key} changed: {} -> undefined`]);
    expect(diffTraces(filled, without, { ignorePaths: [`input.${key}.at`] }).equal).toBe(true);
  });

  it.each(['output.at', 'output'])('does not report an output change when %s is ignored', (ignored) => {
    const output = (at: number) => ({ ...trace, output: { at } });

    expect(diffTraces(output(1), output(2), { ignorePaths: [ignored] })).toEqual({ equal: true, differences: [] });
  });

  it('still reports an output change outside the ignored paths', () => {
    const output = (at: number, answer: string) => ({ ...trace, output: { at, answer } });

    expect(diffTraces(output(1, 'a'), output(2, 'b'), { ignorePaths: ['output.at'] }).differences).toEqual([
      'final output changed',
      'output.answer changed: "a" -> "b"',
    ]);
  });

  it('replays recorded outputs with backwards-compatible helpers', () => {
    const store = new ReplayStore(trace);
    expect(store.nextToolResult('search')).toEqual({ result: 'ok' });
    expect(store.nextLlmResponse()).toEqual({ text: 'answer' });
  });

  it('can replay result events in original event order', () => {
    const store = new ReplayStore(trace);
    expect(store.nextEvent('tool.result', 'search').data).toEqual({ result: 'ok' });
    expect(store.nextEvent('llm.response', 'llm').data).toEqual({ text: 'answer' });
    expect(() => store.nextEvent()).toThrow('Replay exhausted');
  });

  it('throws clear replay mismatch errors for expected event type or name', () => {
    const store = new ReplayStore(trace);

    expect(() => store.nextEvent('llm.response')).toThrow('expected llm.response, got tool.result');
    expect(() => store.nextEvent('tool.result', 'wrong-tool')).toThrow('expected wrong-tool, got search');
  });
});
