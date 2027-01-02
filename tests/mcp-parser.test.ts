import { afterEach, describe, expect, it, vi } from 'vitest';
import { PassThrough, Readable } from 'node:stream';
import { createMcpInterceptor, type McpJsonRpcMessage } from '../src/core/mcp.js';

describe('MCP JSON-RPC Stream Interceptor', () => {
  it('correctly parses single-line JSON messages', async () => {
    const stream = Readable.from(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n']);
    const onMessage = vi.fn();
    
    createMcpInterceptor(stream, onMessage);
    await new Promise((resolve) => stream.on('end', resolve));
    
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list'
    });
  });

  it('correctly parses Content-Length framed JSON messages', async () => {
    const stream = Readable.from([
      'Content-Length: 46\r\n\r\n{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
    ]);
    const onMessage = vi.fn();
    
    createMcpInterceptor(stream, onMessage);
    await new Promise((resolve) => stream.on('end', resolve));
    
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list'
    });
  });

  it('correctly parses Content-Length framed JSON messages with other headers', async () => {
    const stream = Readable.from([
      'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: 46\r\n\r\n{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
    ]);
    const onMessage = vi.fn();
    
    createMcpInterceptor(stream, onMessage);
    await new Promise((resolve) => stream.on('end', resolve));
    
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list'
    });
  });


  it('handles messages split across multiple chunks (fragmented)', async () => {
    const stream = Readable.from([
      '{"jsonrpc":"2.0"',
      ',"id":2,"method":',
      '"tools/call","params":{"name":"test"}}\n'
    ]);
    const onMessage = vi.fn();
    
    createMcpInterceptor(stream, onMessage);
    await new Promise((resolve) => stream.on('end', resolve));
    
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'test' }
    });
  });

  it('handles multiple messages in a single chunk or multiple lines', async () => {
    const stream = Readable.from([
      '{"id":1}\n{"id":2}\n',
      '{"id":3}\n'
    ]);
    const onMessage = vi.fn();
    
    createMcpInterceptor(stream, onMessage);
    await new Promise((resolve) => stream.on('end', resolve));
    
    expect(onMessage).toHaveBeenCalledTimes(3);
    expect(onMessage.mock.calls).toEqual([
      [{ id: 1 }],
      [{ id: 2 }],
      [{ id: 3 }]
    ]);
  });

  it('ignores invalid JSON lines gracefully without crashing', async () => {
    const stream = Readable.from([
      'invalid json\n{"id":4}\n'
    ]);
    const onMessage = vi.fn();
    
    createMcpInterceptor(stream, onMessage);
    await new Promise((resolve) => stream.on('end', resolve));
    
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith({ id: 4 });
  });

  const texts = ['21\u00b0C', '\u0110\u00e0 L\u1ea1t', '\u6771\u4eac', '\u{1f327}'];
  const messages = texts.map((text, id) => ({ jsonrpc: '2.0', id, result: { text } }));

  function frame(message: unknown): Buffer {
    const body = Buffer.from(JSON.stringify(message));
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  }

  async function intercept(chunks: (Buffer | string)[]): Promise<McpJsonRpcMessage[]> {
    const received: McpJsonRpcMessage[] = [];
    const stream = Readable.from(chunks);
    createMcpInterceptor(stream, (message) => received.push(message));
    await new Promise((resolve) => stream.on('end', resolve));
    return received;
  }

  it('reads every framed message with multi-byte text from one chunk', async () => {
    expect(await intercept([Buffer.concat(messages.map(frame))])).toEqual(messages);
  });

  it('reads framed multi-byte messages that arrive as strings', async () => {
    expect(await intercept(messages.map((message) => frame(message).toString()))).toEqual(messages);
  });

  it('reads framed and newline-delimited messages wherever the stream is split', async () => {
    const stream = Buffer.concat([...messages.map(frame), ...messages.map((message) => Buffer.from(`${JSON.stringify(message)}\n`))]);

    for (let split = 1; split < stream.length; split++) {
      expect(await intercept([stream.subarray(0, split), stream.subarray(split)]), `split at byte ${split}`).toEqual([...messages, ...messages]);
    }
  });

  it('reads framed and newline-delimited messages that arrive byte by byte', async () => {
    const stream = Buffer.concat([...messages.map(frame), Buffer.from(JSON.stringify(messages[0]))]);

    expect(await intercept([...stream].map((byte) => Buffer.from([byte])))).toEqual([...messages, messages[0]]);
  });

  it('drops a framed message whose body never fully arrives', async () => {
    expect(await intercept([frame(messages[0]), frame(messages[1]).subarray(0, -1)])).toEqual([messages[0]]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const body = JSON.stringify(messages[0]);
  const laterMessages = [messages[1], messages[2]];

  it.each([
    ['no Content-Length', `Content-Type: application/json\r\n\r\n${body}`],
    ['a Content-Length that is not a number', `Content-Length: abc\r\n\r\n${body}`],
    ['a negative Content-Length', `Content-Length: -5\r\n\r\n${body}`],
    ['a Content-Length with trailing text', `Content-Length: 5x\r\n\r\n${body}`],
    ['a Content-Length above the size limit', `Content-Length: 99999999999\r\n\r\n${body}`],
    ['no blank line before the body', `Content-Length: 5\r\n${body}\n`],
  ])('reads the body and later messages after a header with %s', async (_label, unusable) => {
    const chunks = [Buffer.from(unusable), ...laterMessages.map(frame)];

    expect(await intercept(chunks)).toEqual([messages[0], ...laterMessages]);
    expect(await intercept([Buffer.concat(chunks)])).toEqual([messages[0], ...laterMessages]);
  });

  it('skips blank lines before a header', async () => {
    const blank = Buffer.from('\r\n\r\n\n');
    const chunks = [blank, frame(messages[0]), blank, frame(messages[1])];

    expect(await intercept([Buffer.concat(chunks)])).toEqual([messages[0], messages[1]]);
    expect(await intercept(chunks)).toEqual([messages[0], messages[1]]);
  });

  it('reads later messages after a log line that looks like a header', async () => {
    expect(await intercept(['content-types loaded\n', frame(messages[0]), `${JSON.stringify(messages[1])}\n`])).toEqual([messages[0], messages[1]]);
  });

  it('leaves a header split across chunks intact', async () => {
    expect(await intercept(['Content-Type: application/json\r\nCont', `ent-Length: ${Buffer.byteLength(body)}\r`, '\n\r', `\n${body}`])).toEqual([messages[0]]);
  });

  it('reads a framed message as soon as its last byte arrives', async () => {
    const stream = new PassThrough();
    const onMessage = vi.fn();
    createMcpInterceptor(stream, onMessage);

    stream.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`);
    stream.write(body);

    await vi.waitFor(() => expect(onMessage.mock.calls).toEqual([[messages[0]]]));
  });

  it('drops a message above the size limit, says so, and reads the next one', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mebibyte = Buffer.alloc(1024 * 1024, 'x');

    const received = await intercept([...Array.from({ length: 65 }, () => mebibyte), `"}\n${JSON.stringify(messages[0])}\n`]);

    expect(received).toEqual([messages[0]]);
    expect(log.mock.calls).toEqual([['MCP message above 64 MiB was not recorded']]);
  });
});
