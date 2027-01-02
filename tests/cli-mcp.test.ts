import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { execa } from 'execa';
import { build } from 'tsup';
import { latestTracePath, readTrace } from '../src/core/storage.js';

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'agentrec-cli-mcp-'));
}

describe('CLI mcp command', () => {
  it('transparently proxies Stdio and records MCP tool calls/results into a trace', async () => {
    const dir = await tempDir();
    
    // Path to a mock MCP server that simply responds to a tool call
    const mockServerPath = join(__dirname, 'mock-mcp-server.ts');
    
    // Start the agentrec mcp command in the background
    const proxy = execa('node', [
      '--import',
      'tsx',
      'src/cli/index.ts',
      'mcp',
      '--dir',
      dir,
      '--',
      'npx',
      'tsx',
      mockServerPath
    ], {
      stdio: ['pipe', 'pipe', 'inherit']
    });

    // Write a mock tools/call request to the proxy stdin
    const request = {
      jsonrpc: '2.0',
      id: 'request-123',
      method: 'tools/call',
      params: {
        name: 'calculate_sum',
        arguments: { a: 5, b: 10 }
      }
    };
    
    proxy.stdin!.write(JSON.stringify(request) + '\n');

    // Read the stdout from the proxy to verify transparency
    let stdoutBuffer = '';
    await new Promise<void>((resolve) => {
      proxy.stdout!.on('data', (chunk) => {
        stdoutBuffer += chunk.toString();
        if (stdoutBuffer.includes('request-123')) {
          resolve();
        }
      });
    });

    // Parse the response from the mock server that was piped through
    const response = JSON.parse(stdoutBuffer.trim());
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 'request-123',
      result: { sum: 15 }
    });

    // Gracefully close stdin to let the mock server and proxy exit
    proxy.stdin!.end();
    await proxy;

    // Verify trace generation
    const latestPath = await latestTracePath(dir);
    const trace = await readTrace(latestPath);

    expect(trace.status).toBe('completed');
    
    // Find tool call and result events
    const toolCall = trace.events.find(e => e.type === 'tool.call');
    const toolResult = trace.events.find(e => e.type === 'tool.result');

    expect(toolCall).toBeDefined();
    expect(toolCall?.name).toBe('calculate_sum');
    expect(toolCall?.data).toEqual({ a: 5, b: 10 });

    expect(toolResult).toBeDefined();
    expect(toolResult?.name).toBe('calculate_sum');
    expect(toolResult?.data).toEqual({ sum: 15 });

    await rm(dir, { recursive: true, force: true });
  }, 30000);
});

describe('built CLI mcp command when the server exits first', () => {
  let buildDir: string;

  beforeAll(async () => {
    buildDir = await mkdtemp(resolve('.cli-build-'));
    await build({ entry: ['src/cli/index.ts'], format: ['esm'], outDir: buildDir, config: false, silent: true });
  }, 60000);

  afterAll(() => rm(buildDir, { recursive: true, force: true }));

  async function runWithOpenStdin(answerBytes: number, serverExitCode: number) {
    const dir = await tempDir();
    const proxy = spawn(process.execPath, [
      join(buildDir, 'index.js'),
      'mcp',
      '--dir',
      dir,
      '--',
      process.execPath,
      join(__dirname, 'exiting-mcp-server.mjs'),
      String(answerBytes),
      String(serverExitCode),
    ]);
    const chunks: Buffer[] = [];
    const closed = once(proxy, 'close');
    proxy.stderr.resume();

    try {
      proxy.stdin.write(`${JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'read', arguments: {} } })}\n`);
      await sleep(1000);
      proxy.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      const [exitCode] = await Promise.race([
        closed,
        sleep(15000, undefined, { ref: false }).then(() => {
          throw new Error('proxy still running 15s after the server exited');
        }),
      ]);
      const trace = await readTrace(await latestTracePath(dir));
      return { exitCode, output: Buffer.concat(chunks).toString('utf8'), trace };
    } finally {
      proxy.kill();
      await closed;
      await rm(dir, { recursive: true, force: true });
    }
  }

  it.each([
    [0, 0, 'completed'],
    [3, 1, 'failed'],
  ])('exits while the client is idle after the server exits with %i', async (serverExitCode, exitCode, status) => {
    const run = await runWithOpenStdin(0, serverExitCode);

    expect(run.exitCode).toBe(exitCode);
    expect(run.trace.status).toBe(status);
  }, 30000);

  it('delivers a large last answer before it exits', async () => {
    const answerBytes = 8 * 1024 * 1024;

    const run = await runWithOpenStdin(answerBytes, 0);

    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.output).result.text).toHaveLength(answerBytes);
    expect(run.trace.status).toBe('completed');
    expect(run.trace.events.find((event) => event.type === 'tool.result')?.name).toBe('read');
  }, 30000);

  it('keeps a session open past 100 MB of server output', async () => {
    const dir = await tempDir();
    const notifications = 110;
    const proxy = spawn(process.execPath, [
      join(buildDir, 'index.js'),
      'mcp',
      '--dir',
      dir,
      '--',
      process.execPath,
      join(__dirname, 'chatty-mcp-server.mjs'),
      String(notifications),
    ]);
    const closed = once(proxy, 'close');
    let lines = 0;
    proxy.stderr.resume();
    proxy.stdout.on('data', (chunk: Buffer) => {
      for (const byte of chunk) if (byte === 10) lines += 1;
    });

    try {
      const [exitCode] = await closed;

      expect(lines).toBe(notifications);
      expect(exitCode).toBe(0);
      expect((await readTrace(await latestTracePath(dir))).status).toBe('completed');
    } finally {
      proxy.kill();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});
