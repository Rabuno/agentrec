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

function parseContentLengthMessage(buffer: Buffer): { body: string; remaining: Buffer } | null {
  // Ensure the buffer starts with an HTTP-style header to prevent false matches in JSON bodies
  if (!startsWithHeader(buffer)) return null;

  const text = buffer.toString('latin1');
  const separatorMatch = text.match(/\r?\n\r?\n/);
  if (!separatorMatch) return null;

  const separatorIndex = separatorMatch.index!;
  const separatorLength = separatorMatch[0].length;
  const headerBlock = text.slice(0, separatorIndex);

  const contentLengthMatch = headerBlock.match(/Content-Length:\s*(\d+)/i);
  if (!contentLengthMatch) return null;

  const contentLength = parseInt(contentLengthMatch[1], 10);
  const bodyStartIndex = separatorIndex + separatorLength;
  const bodyEndIndex = bodyStartIndex + contentLength;

  if (buffer.length >= bodyEndIndex) {
    return { body: buffer.toString('utf8', bodyStartIndex, bodyEndIndex), remaining: buffer.subarray(bodyEndIndex) };
  }

  return null;
}

function startsWithHeader(buffer: Buffer): boolean {
  return /^\s*content-(length|type)/i.test(buffer.toString('latin1'));
}

export function createMcpInterceptor(
  stream: Readable,
  onMessage: (message: McpJsonRpcMessage) => void
): void {
  let buffer: Buffer = Buffer.alloc(0);

  stream.on('data', (chunk: Buffer | string) => {
    buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
    
    let processing = true;
    while (processing) {
      processing = false;
      
      // 1. Try parsing Content-Length framing
      const parsed = parseContentLengthMessage(buffer);
      if (parsed) {
        buffer = parsed.remaining;
        tryParseJson(parsed.body, onMessage);
        processing = true;
        continue;
      }
      
      // If we have a partial Content-Length/Type header at the start of buffer, wait for more data.
      if (startsWithHeader(buffer)) {
        break;
      }
      
      // 2. Fallback to newline-delimited JSON
      const boundary = buffer.indexOf('\n');
      if (boundary !== -1) {
        const line = buffer.toString('utf8', 0, boundary).trim();
        buffer = buffer.subarray(boundary + 1);
        
        if (line) {
          tryParseJson(line, onMessage);
        }
        processing = true;
      }
    }
  });

  stream.on('end', () => {
    const line = buffer.toString('utf8').trim();
    if (line) tryParseJson(line, onMessage);
  });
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

    this.clientStdin.on('error', (error) => this.endSession(error));
    this.clientStdout.on('error', (error) => this.endSession(error));

    createMcpInterceptor(stdinInterceptorStream, (msg) => this.recordCall(msg));
    createMcpInterceptor(stdoutInterceptorStream, (msg) => this.recordAnswer(msg));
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

  private endSession(error: Error): void {
    console.error(`MCP client disconnected: ${error.message}`);
    this.clientStdin.unpipe(this.serverStdin);
    this.serverStdin.end();
  }
}
