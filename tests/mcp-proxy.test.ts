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
      call: (id: number, name: string) =>
        clientStdin.write(`${JSON.stringify({ id, method: 'tools/call', params: { name, arguments: {} } })}\n`),
      answer: (id: number) => serverStdout.write(`${JSON.stringify({ id, result: { id } })}\n`),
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

  it.each(['clientStdin', 'clientStdout'] as const)('ends the server input and keeps recording after %s fails', async (stream) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const proxy = startProxy();
    proxy.call(1, 'slow');
    await vi.waitFor(() => expect(proxy.toolEvents()).toHaveLength(1));

    proxy[stream].destroy(new Error('broken pipe'));
    await vi.waitFor(() => expect(proxy.serverStdin.writableFinished).toBe(true));
    if (stream === 'clientStdout') proxy.call(2, 'late');
    proxy.answer(1);

    await vi.waitFor(() => expect(proxy.toolEvents()).toContain('tool.result slow'));
    expect(log).toHaveBeenCalledWith('MCP client disconnected: broken pipe');
  });
});
