# agentrec

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/Rabuno/agentrec/ci.yml?style=flat-square)](https://github.com/Rabuno/agentrec/actions)
[![CodeQL](https://github.com/Rabuno/agentrec/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/Rabuno/agentrec/security/code-scanning)

> Ship AI agents with a black box recorder: local traces, replayable outputs, HTML reports, and CI regression checks.

`agentrec` is a local-first CLI and TypeScript SDK for recording AI agent runs. It captures prompts, tool calls, model responses, errors, timings, metadata, and final outputs as portable JSON traces you can inspect, replay, diff, and share as self-contained HTML.

The package is not on npm yet: install it from source (see [Quickstart](#quickstart)).

No SaaS. No account. No vendor lock-in. Traces stay on disk in your repo or CI artifacts.

![agentrec trace report — status badge, summary metrics, metadata/input/output panels, and the full events timeline](docs/images/report-demo.gif)

## Why agentrec?

Production AI agents are opaque. When an agent breaks in production, you need more than logs — you need the full flight recording. agentrec captures every step of an agent run so you can:

| Problem | How agentrec helps |
|---|---|
| "The agent gave a wrong answer yesterday but works now." | **Diff** two traces to pinpoint exactly what changed. |
| "A tool call returned garbage and poisoned the context." | **Replay** recorded outputs to isolate the failure. |
| "The regression suite doesn't cover agent behavior." | Record baselines, then **test** new runs against them in CI. |
| "I need to explain this agent run to my team." | Generate a self-contained **HTML report** and share the file. |

## Key Features

- **Record** — Capture prompts, tool calls, LLM responses, timings, and metadata as portable JSON traces.
- **Replay** — Replay recorded outputs in original event order for deterministic testing and debugging.
- **Diff** — Compare traces with stable object ordering, nested event-data checks, volatile-field ignores, and JSON output for CI.
- **Report** — Generate self-contained HTML reports you can share or archive.
- **Redaction** — Replace common secret keys and token-like strings before saving traces or reports.
- **CLI & SDK** — Use the CLI for quick inspection, or the TypeScript SDK for programmatic recording.
- **CI-ready** — `agentrec test` compares new traces to baselines with exit-code signaling and isolated run directories.
- **MCP Proxy** — Intercept Stdio JSON-RPC traffic between MCP clients (Claude Desktop, Cursor) and MCP servers with zero code changes.
- **Adapters** — transparent recording for the Vercel AI SDK and the OpenAI SDK: wrap once per run, no per-step record calls (see [Adapters](#adapters) below).

## Quickstart

### Install from source

`@rabuno/agentrec` is not on npm yet. Build the tarball from a clone (Node.js 20 or newer):

```bash
git clone https://github.com/Rabuno/agentrec.git
cd agentrec
```

```bash
npm ci
npm run build
npm pack
```

### Record your first trace

From the `agentrec` clone, create a project next to it and install the tarball there:

```bash
mkdir ../my-agent && cd ../my-agent
npm init -y
npm install ../agentrec/rabuno-agentrec-*.tgz
npx agentrec init
cat > agent.mjs <<'EOF'
import { createRecorder } from '@rabuno/agentrec';

const r = createRecorder();
r.startRun({ q: 'hello' });
r.recordToolCall('lookup', { key: 'greeting' });
r.recordToolResult('lookup', { value: 'world' });
await r.finishRun({ answer: 'world' });
EOF
npx agentrec record -- node agent.mjs
npx agentrec show "$(npx agentrec latest)"
```

Run `npx agentrec` only inside a project where the tarball is installed: anywhere else npm would fetch an unrelated package named `agentrec`.

### SDK usage

```ts
import { createRecorder } from '@rabuno/agentrec';

const recorder = createRecorder({
  metadata: { agent: 'support-bot', v: '1.2.0' },
  // Redaction is enabled by default for common secret keys/token-like strings.
  redaction: {
    rules: [{ key: 'apiKey' }, { path: 'metadata.customerEmail' }, { pattern: /Bearer\s+\S+/g }]
  }
});
recorder.startRun({ question: 'How do I debug an agent?' });

recorder.recordToolCall('search', { query: 'agent debugging' });
recorder.recordToolResult('search', { snippet: 'Record, replay, test.' });

recorder.recordLlmRequest({ model: 'gpt-4.1', prompt: '...' });
recorder.recordLlmResponse({ text: 'Use a flight recorder.' });

await recorder.finishRun({ answer: 'Use a flight recorder.' });
```

## Adapters

### Vercel AI SDK — transparent recording

Wrap a model once per run with `agentrecMiddleware` and every `generateText`/`streamText`
call in that run is recorded automatically — no per-step `recordLlmRequest`/`recordToolCall` calls.

```ts
import { createRecorder } from '@rabuno/agentrec';
import { agentrecMiddleware } from '@rabuno/agentrec/ai';
import { wrapLanguageModel, generateText } from 'ai';
import { openai } from '@ai-sdk/openai';

const recorder = createRecorder({ metadata: { agent: 'support-bot' } });
recorder.startRun({ question });

const model = wrapLanguageModel({ model: openai('gpt-4o'), middleware: agentrecMiddleware(recorder) });
const { text } = await generateText({ model, prompt: question, tools });

await recorder.finishRun({ text });
```

Requires `ai@^7.0.0` as a peer dependency. LLM requests/responses and tool calls are
recorded automatically; tool *results* are reconstructed from the next step's prompt,
so a run that ends mid-tool-call (no further step) won't have its last tool result
recorded. Wrap a fresh model per run (`wrapLanguageModel(...)` inside your run function,
not module-level) — reusing one wrapped model across multiple runs keeps a
tool-call-ID dedupe set that grows for the process lifetime. See
[`examples/vercel-ai-sdk`](examples/vercel-ai-sdk) for a runnable, no-API-key example.

### OpenAI SDK — transparent recording

Wrap a client once with `wrapOpenAI` and every `chat.completions.create()` call is
recorded automatically — no per-call `recordLlmRequest`/`recordToolCall` calls.

```ts
import { createRecorder } from '@rabuno/agentrec';
import { wrapOpenAI } from '@rabuno/agentrec/openai';
import OpenAI from 'openai';

const recorder = createRecorder({ metadata: { agent: 'support-bot' } });
recorder.startRun({ question });

const client = wrapOpenAI(new OpenAI(), recorder);
const completion = await client.chat.completions.create({ model: 'gpt-4o', messages, tools });

await recorder.finishRun({ text: completion.choices[0]?.message.content });
```

`wrapOpenAI` **mutates the client you pass in and returns it** (not a copy) — reassigns
`chat.completions.create` in place so every other resource on the client and helpers
built on `create` (`.parse()`, `.stream()`, `runTools()`) keep working. LLM requests/
responses and function tool calls are recorded automatically; tool *results* are
reconstructed from the next request's `messages` array, so a run that ends mid-tool-call
(no further request) won't have its last tool result recorded. `stream.tee()` bypasses
recording for the teed branch. Covers the Chat Completions API only (not yet the
Responses API).

**Wrap the client once, not per run** — unlike the Vercel AI SDK adapter above (where
`wrapLanguageModel` returns a fresh, cheap-to-recreate model object), `wrapOpenAI`
mutates the client and its recorder is fixed at wrap time. Calling `wrapOpenAI` again
on the same client double-wraps it (every call then records twice). For multiple runs,
wrap once and call `recorder.startRun()`/`finishRun()` per run on that same recorder —
`AgentRecorder` supports being reused sequentially across runs. See
[`examples/openai-adapter`](examples/openai-adapter) for a runnable, no-API-key example.

### MCP Proxy — transparent recording for Claude Desktop and Cursor

Record tool calls executed by Model Context Protocol (MCP) servers with **zero code modifications**. Wrap any MCP server command with `agentrec mcp -- <command>`:

```bash
# Intercept and record Stdio JSON-RPC traffic
npx agentrec mcp -- python -m my_mcp_server
```

The client starts the proxy from its own working directory, so use absolute paths: `/path/to/agentrec` is your built clone, and `--dir` sets where traces are saved.

#### Claude Desktop setup (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "my-server": {
      "command": "node",
      "args": ["/path/to/agentrec/dist/cli/index.js", "mcp", "--dir", "/path/to/project/.agentrec/runs", "--", "node", "/path/to/server.js"]
    }
  }
}
```

#### Cursor setup (`mcp.json`)

```json
{
  "mcpServers": {
    "my-server": {
      "command": "node",
      "args": ["/path/to/agentrec/dist/cli/index.js", "mcp", "--dir", "/path/to/project/.agentrec/runs", "--", "python", "-m", "my_mcp_server"]
    }
  }
}
```

Every `tools/call` request and response is automatically captured into the `--dir` directory (default `.agentrec/runs/`) while preserving stream transparency. See [`examples/mcp-proxy`](examples/mcp-proxy) for a runnable example.

### CLI commands

| Command | Description |
|---|---|
| `agentrec init` | Create `.agentrec/` folders and config. |
| `agentrec record -- <cmd>` | Run a command with agentrec env vars. |
| `agentrec mcp -- <cmd>` | Run MCP server process and proxy Stdio JSON-RPC traffic to record trace. |
| `agentrec show <trace>` | Render a trace timeline to stdout. |
| `agentrec report <trace>` | Generate a self-contained HTML report with default redaction. |
| `agentrec list` | List recent traces with status and timings. |
| `agentrec latest` | Print the path of the newest finished trace (skips still-running runs). |
| `agentrec replay <trace>` | Print recorded replay outputs. |
| `agentrec diff <a> <b> [--json]` | Detect output/event/tool-call regressions (supports `--json`). |
| `agentrec test <baseline> -- <cmd>` | Run command in an isolated trace dir and compare its trace to baseline. |
| `agentrec baseline create <name> [trace]` | Save a trace (default: latest) as a named baseline. |
| `agentrec baseline update <name> [trace]` | Update a baseline — prints the diff before overwriting. |
| `agentrec baseline list` | List saved baselines with status and timings. |

## Quick demo: record → show → report → diff

```bash
npm ci && npm run build
npm run example

TRACE=$(node dist/cli/index.js latest)
node dist/cli/index.js list
node dist/cli/index.js show "$TRACE"
node dist/cli/index.js report "$TRACE" --output /tmp/agentrec-demo.html
node dist/cli/index.js diff "$TRACE" "$TRACE"          # should print "No regression detected"
node dist/cli/index.js diff "$TRACE" "$TRACE" --json   # JSON output for CI pipelines

node dist/cli/index.js baseline create happy-path "$TRACE"
node dist/cli/index.js baseline list
node dist/cli/index.js test happy-path -- npm run example   # compares the next run against the baseline
```

![agentrec trace report header, summary metrics, and status badge](docs/images/report.gif)

Open `/tmp/agentrec-demo.html` in your browser to see the full trace report.

`agentrec test` takes the name of a saved baseline or the path to a trace file. If a file exists at that path, it is used instead of the named baseline. Anything with a folder in it, such as `../x`, is always read as a path.

## Examples

- **[Basic agent](examples/basic-agent/agent.ts)** — Search + LLM pattern with a fake provider (no API key needed).
- **[OpenAI wrapper](examples/openai-wrapper/agent.ts)** — Wrap an OpenAI-style call with tracing (dry-run by default).
- **[OpenAI adapter](examples/openai-adapter/agent.ts)** — Transparent recording with OpenAI SDK (`wrapOpenAI`).
- **[Vercel AI SDK](examples/vercel-ai-sdk/agent.ts)** — Transparent recording with Vercel AI SDK (`agentrecMiddleware`).
- **[MCP proxy](examples/mcp-proxy/agent.ts)** — Zero-code transparent recording for Model Context Protocol servers.
- **[Multi-step agent](examples/multi-step-agent/agent.ts)** — A realistic multi-step agent with planning, tool calls, and structured output.

## Trace format

Traces are portable JSON files validated by a Zod schema. The schema version is `agentrec.trace.v1` and the format is designed to be:

- **Stable** — backward-compatible across minor versions.
- **Inspectable** — open in any text editor or JSON viewer.
- **CI-friendly** — store baselines in git, compare in CI pipelines.

## Non-goals

Not an agent framework, not a SaaS dashboard, and not a full observability platform. `agentrec` is intentionally boring infrastructure for local traces and regression checks.

## Roadmap

LangChain adapter, GitHub Action, OpenTelemetry export, Python SDK.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and PR guidelines.

## License

MIT
