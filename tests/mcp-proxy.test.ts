import { afterEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { createRecorder } from '../src/core/recorder.js';
import { McpProxy } from '../src/core/mcp.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { latestTracePath, readTrace } from '../src/core/storage.js';

describe('McpProxy', () => {
  it('correlates tool call and result and records them using in-memory streams', async () => {
    const runDir = await mkdtemp(join(tmpdir(), 'agentrec-mcp-proxy-test-'));
    const recorder = createRecorder({ runDir });
    recorder.startRun();

    const clientStdin = new PassThrough();
    const clientStdout = new PassThrough();
    const serverStdin = new PassThrough();
    const serverStdout = new PassThrough();

    const proxy = new McpProxy(recorder, clientStdin, clientStdout, serverStdin, serverStdout);
    proxy.start();

    // 1. Simulate client sending tools/call request
    const toolCallRequest = {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'test_tool',
        arguments: { arg1: 'val1' }
      }
    };
    clientStdin.write(JSON.stringify(toolCallRequest) + '\n');

    // 2. Verify that the request is piped transparently to server
    await new Promise<void>((resolve) => {
      serverStdin.once('data', (chunk) => {
        const received = JSON.parse(chunk.toString().trim());
        expect(received).toEqual(toolCallRequest);
        resolve();
      });
    });

    // 3. Simulate server returning tool result
    const toolCallResponse = {
      jsonrpc: '2.0',
      id: 42,
      result: { output: 'success' }
    };
    serverStdout.write(JSON.stringify(toolCallResponse) + '\n');

    // 4. Verify that the response is piped transparently to client
    await new Promise<void>((resolve) => {
      clientStdout.once('data', (chunk) => {
        const received = JSON.parse(chunk.toString().trim());
        expect(received).toEqual(toolCallResponse);
        resolve();
      });
    });

    await recorder.finishRun();

    const path = await latestTracePath(runDir);
    const trace = await readTrace(path);

    expect(trace.events.some(e => e.type === 'tool.call' && e.name === 'test_tool' && e.data?.arg1 === 'val1')).toBe(true);
    expect(trace.events.some(e => e.type === 'tool.result' && e.name === 'test_tool' && (e.data as any)?.output === 'success')).toBe(true);

    await rm(runDir, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function startProxy() {
    const recorder = createRecorder({ autoSave: false });
    recorder.startRun();
    const [clientStdin, clientStdout, serverStdin, serverStdout] = Array.from({ length: 4 }, () => new PassThrough());
    new McpProxy(recorder, clientStdin, clientStdout, serverStdin, serverStdout).start();
    serverStdin.resume();

    return {
      clientStdin,
      clientStdout,
      serverStdin,
      serverStdout,
      call: (id: number, name: string) =>
        clientStdin.write(`${JSON.stringify({ id, method: 'tools/call', params: { name, arguments: {} } })}\n`),
      answer: (id: number) => serverStdout.write(`${JSON.stringify({ id, result: { id } })}\n`),
      send: (from: 'client' | 'server', message: unknown) =>
        (from === 'client' ? clientStdin : serverStdout).write(`${JSON.stringify(message)}\n`),
      toolData: () => recorder.currentTrace().events.filter((event) => event.type === 'tool.result').map((event) => event.data),
      toolEvents: () =>
        recorder
          .currentTrace()
          .events.filter((event) => event.type.startsWith('tool.'))
          .map((event) => `${event.type} ${event.name}`),
    };
  }

  it('keeps recording later calls when the server never answers one', async () => {
    const proxy = startProxy();
    proxy.clientStdout.resume();

    proxy.call(1, 'silent');
    proxy.call(2, 'answered');
    await vi.waitFor(() => expect(proxy.toolEvents()).toHaveLength(2));
    proxy.answer(2);

    await vi.waitFor(() =>
      expect(proxy.toolEvents()).toEqual(['tool.call silent', 'tool.call answered', 'tool.result answered']),
    );
  });

  it('records an error answer as the tool result', async () => {
    const proxy = startProxy();
    proxy.clientStdout.resume();
    proxy.call(1, 'broken');
    await vi.waitFor(() => expect(proxy.toolEvents()).toHaveLength(1));

    proxy.send('server', { id: 1, error: { code: -32000, message: 'boom' } });

    await vi.waitFor(() => expect(proxy.toolData()).toEqual([{ error: { code: -32000, message: 'boom' } }]));
  });

  it('records only tool calls that have an id and a name, and one answer for each', async () => {
    const proxy = startProxy();
    proxy.clientStdout.resume();
    proxy.send('client', null);
    proxy.send('client', { method: 'tools/call', params: { name: 'no-id' } });
    proxy.send('client', { id: 1, method: 'tools/call' });
    proxy.send('client', { id: 2, method: 'tools/list', params: { name: 'not-a-call' } });
    proxy.call(3, 'real');
    await vi.waitFor(() => expect(proxy.toolEvents()).toEqual(['tool.call real']));

    proxy.send('server', null);
    proxy.send('server', { method: 'notifications/progress' });
    proxy.answer(2);
    proxy.answer(3);
    proxy.answer(3);
    proxy.call(4, 'last');
    await vi.waitFor(() => expect(proxy.toolEvents()).toContain('tool.call last'));
    proxy.answer(4);

    await vi.waitFor(() => expect(proxy.toolData()).toEqual([{ id: 3 }, { id: 4 }]));
    expect(proxy.toolEvents()).toEqual(['tool.call real', 'tool.result real', 'tool.call last', 'tool.result last']);
  });

  it.each([
    ['clientStdin', 'client'],
    ['clientStdout', 'client'],
    ['serverStdin', 'server'],
  ] as const)('stops taking calls and keeps recording answers after %s fails', async (stream, peer) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const proxy = startProxy();
    proxy.call(1, 'slow');
    await vi.waitFor(() => expect(proxy.toolEvents()).toHaveLength(1));

    proxy[stream].destroy(new Error('broken pipe'));
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    if (stream !== 'serverStdin') await vi.waitFor(() => expect(proxy.serverStdin.writableFinished).toBe(true));
    if (stream !== 'clientStdin') proxy.call(2, 'late');
    proxy.answer(1);
    await vi.waitFor(() => expect(proxy.toolEvents()).toContain('tool.result slow'));
    proxy.answer(1);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(proxy.toolEvents()).toEqual(['tool.call slow', 'tool.result slow']);
    expect(log.mock.calls).toEqual([[`MCP ${peer} disconnected: broken pipe`]]);
  });

  it('ends the session when the server output fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const proxy = startProxy();

    proxy.serverStdout.destroy(new Error('read failed'));

    await vi.waitFor(() => expect(proxy.serverStdin.writableFinished).toBe(true));
    expect(log.mock.calls).toEqual([['MCP server disconnected: read failed']]);
  });

  it('forwards every byte unchanged in both directions, whatever it can record', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const proxy = startProxy();
    const collect = (stream: PassThrough) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      return () => Buffer.concat(chunks);
    };
    const toServer = collect(proxy.serverStdin);
    const toClient = collect(proxy.clientStdout);
    const input = Buffer.concat([
      Buffer.from('Content-Length: 99999999999\r\n\r\n{"id":1}\r\n\r\nContent-Type: a/b\r\n\r\nContent-Length: -1\r\n\r\n'),
      Buffer.from([0xff, 0xfe, 0x00, 0xc3, 0x0a, 0x80]),
      Buffer.alloc(65 * 1024 * 1024, 'x'),
    ]);

    proxy.clientStdin.write(input);
    proxy.serverStdout.write(input);

    await vi.waitFor(() => expect([toServer().length, toClient().length]).toEqual([input.length, input.length]));
    expect(toServer().equals(input)).toBe(true);
    expect(toClient().equals(input)).toBe(true);
  });
});
