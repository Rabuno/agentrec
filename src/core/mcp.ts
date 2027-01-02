import type { Readable, Writable } from 'node:stream';
import { PassThrough } from 'node:stream';
import type { AgentRecorder } from './recorder.js';

export interface McpJsonRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: {
    name?: string;
    arguments?: Record<string, unknown>;
    [key: string]: unknown;
  };
  result?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

function tryParseJson(text: string, onMessage: (message: McpJsonRpcMessage) => void): void {
  try {
    const json = JSON.parse(text);
    onMessage(json);
  } catch {
    // Ignore invalid JSON lines gracefully
  }
}

const MAX_MESSAGE_MIB = 64;
const MAX_MESSAGE_BYTES = MAX_MESSAGE_MIB * 1024 * 1024;

class McpMessageReader {
  private chunks: Buffer[] = [];
  private size = 0;
  private headerLength: number | undefined;
  private bodyLength: number | undefined;

  constructor(private onMessage: (message: McpJsonRpcMessage) => void) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;

    const canAdvance = this.bodyLength === undefined ? chunk.includes('\n') : this.size >= this.bodyLength;
    if (canAdvance) this.keep(this.consume(Buffer.concat(this.chunks)));

    if (this.size > MAX_MESSAGE_BYTES) {
      console.error(`MCP message above ${MAX_MESSAGE_MIB} MiB was not recorded`);
      this.keep(Buffer.alloc(0));
    }
  }

  end(): void {
    tryParseJson(Buffer.concat(this.chunks).toString('utf8'), this.onMessage);
  }

  private keep(rest: Buffer): void {
    this.chunks = [rest];
    this.size = rest.length;
  }

  private consume(buffer: Buffer): Buffer {
    let offset = 0;
    while (true) {
      const newline = buffer.indexOf('\n', offset);
      const end = this.bodyLength === undefined ? newline : offset + this.bodyLength;
      if (end === -1 || end > buffer.length) return buffer.subarray(offset);

      const text = buffer.toString('utf8', offset, end);
      if (this.bodyLength === undefined) {
        this.readLine(text.trim());
        offset = end + 1;
      } else {
        this.bodyLength = undefined;
        tryParseJson(text, this.onMessage);
        offset = end;
      }
    }
  }

  private readLine(line: string): void {
    if (line === '') {
      this.bodyLength = this.headerLength;
      this.headerLength = undefined;
      return;
    }

    const header = line.match(/content-length:\s*(\d+)$/i);
    if (header) {
      const length = Number(header[1]);
      this.headerLength = length <= MAX_MESSAGE_BYTES ? length : undefined;
      tryParseJson(line.slice(0, header.index), this.onMessage);
      return;
    }

    if (/^[\w-]+:/.test(line)) return;
    this.headerLength = undefined;
    tryParseJson(line, this.onMessage);
  }
}

export function createMcpInterceptor(
  stream: Readable,
  onMessage: (message: McpJsonRpcMessage) => void
): void {
  const reader = new McpMessageReader(onMessage);
  stream.on('data', (chunk: Buffer | string) => reader.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
  stream.on('end', () => reader.end());
}

export class McpProxy {
  private pendingCalls = new Map<string | number, string>();

  constructor(
    private recorder: AgentRecorder,
    private clientStdin: Readable,
    private clientStdout: Writable,
    private serverStdin: Writable,
    private serverStdout: Readable
  ) {}

  start(): void {
    const stdinInterceptorStream = new PassThrough();
    const stdoutInterceptorStream = new PassThrough();

    this.clientStdin.pipe(stdinInterceptorStream);
    this.clientStdin.pipe(this.serverStdin);

    this.serverStdout.pipe(stdoutInterceptorStream);
    this.serverStdout.pipe(this.clientStdout);

    for (const stream of [this.clientStdin, this.clientStdout]) {
      stream.on('error', (error: Error) => this.endSession('client', error));
    }
    for (const stream of [this.serverStdin, this.serverStdout]) {
      stream.on('error', (error: Error) => this.endSession('server', error));
    }

    createMcpInterceptor(stdinInterceptorStream, (msg) => this.recordCall(msg));
    createMcpInterceptor(stdoutInterceptorStream, (msg) => this.recordAnswer(msg));
  }

  releaseClientInput(): void {
    this.clientStdin.destroy();
  }

  private recordCall(msg: McpJsonRpcMessage): void {
    if (msg && msg.method === 'tools/call') {
      const id = msg.id;
      const name = msg.params?.name;
      const toolArgs = msg.params?.arguments;
      if (id !== undefined && name) {
        this.pendingCalls.set(id, name);
        this.recorder.recordToolCall(name, toolArgs as Record<string, unknown> | undefined);
      }
    }
  }

  private recordAnswer(msg: McpJsonRpcMessage): void {
    if (msg && msg.id !== undefined) {
      const name = this.pendingCalls.get(msg.id);
      if (name) {
        this.pendingCalls.delete(msg.id);
        if (msg.result !== undefined) {
          this.recorder.recordToolResult(name, msg.result as Record<string, unknown> | undefined);
        } else if (msg.error !== undefined) {
          this.recorder.recordToolResult(name, { error: msg.error } as Record<string, unknown>);
        }
      }
    }
  }

  private endSession(peer: 'client' | 'server', error: Error): void {
    console.error(`MCP ${peer} disconnected: ${error.message}`);
    this.clientStdin.unpipe();
    this.serverStdin.end();
  }
}
