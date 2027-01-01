import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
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
});
