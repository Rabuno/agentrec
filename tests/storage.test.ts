import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_RUN_DIR, latestTracePath, listTraces, resolveBaselinePath, resolveRunDir, saveTrace } from '../src/core/storage.js';
import { TRACE_SCHEMA_VERSION, type AgentTrace } from '../src/core/types.js';

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'agentrec-storage-'));
}

function makeTrace(overrides: Partial<AgentTrace> & { runId: string }): AgentTrace {
  return {
    schemaVersion: TRACE_SCHEMA_VERSION,
    status: 'completed',
    startedAt: new Date(0).toISOString(),
    events: [],
    ...overrides,
  };
}

describe('latestTracePath', () => {
  it('skips a mid-run trace (status: running) and returns the newest completed one', async () => {
    const dir = await tempDir();
    try {
      await saveTrace(makeTrace({ runId: 'run_older', status: 'completed' }), dir);
      // simulate incremental persistence: the newest file on disk by mtime is still running
      await saveTrace(makeTrace({ runId: 'run_newer', status: 'running' }), dir);

      const path = await latestTracePath(dir);
      expect(path).toBe(join(dir, 'run_older.json'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws a clear error when every trace on disk is still running', async () => {
    const dir = await tempDir();
    try {
      await saveTrace(makeTrace({ runId: 'run_stuck', status: 'running' }), dir);
      await expect(latestTracePath(dir)).rejects.toThrow('still be in progress or crashed');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('skips a corrupt trace file and returns the newest valid completed one', async () => {
    const dir = await tempDir();
    try {
      await saveTrace(makeTrace({ runId: 'run_older', status: 'completed' }), dir);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await writeFile(join(dir, 'run_corrupt.json'), 'not json at all!', 'utf8');

      const path = await latestTracePath(dir);
      expect(path).toBe(join(dir, 'run_older.json'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws a clear error when every trace on disk is corrupt', async () => {
    const dir = await tempDir();
    try {
      await writeFile(join(dir, 'run_corrupt.json'), 'invalid json', 'utf8');
      await expect(latestTracePath(dir)).rejects.toThrow('No completed trace found');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('listTraces', () => {
  it('sorts trace files newest-first by mtime', async () => {
    const dir = await tempDir();
    try {
      const older = await saveTrace(makeTrace({ runId: 'run_older' }), dir);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const newer = await saveTrace(makeTrace({ runId: 'run_newer' }), dir);

      const files = await listTraces(dir);
      expect(files.map((f) => f.path)).toEqual([newer, older]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('ignores non-.json files', async () => {
    const dir = await tempDir();
    try {
      await saveTrace(makeTrace({ runId: 'run_a' }), dir);
      await writeFile(join(dir, 'notes.txt'), 'not a trace', 'utf8');

      const files = await listTraces(dir);
      expect(files).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns an empty array for an empty dir', async () => {
    const dir = await tempDir();
    try {
      await expect(listTraces(dir)).resolves.toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws for a missing dir', async () => {
    const dir = join(tmpdir(), `agentrec-storage-missing-${process.pid}`);
    await expect(listTraces(dir)).rejects.toThrow();
  });
});

describe('resolveBaselinePath', () => {
  async function withBaselineDir(run: (dir: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'agentrec-resolve-baseline-'));
    try {
      await run(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('resolves a name inside the baseline directory', async () => {
    await withBaselineDir(async (dir) => {
      await writeFile(join(dir, 'happy-path.json'), '{}');
      expect(await resolveBaselinePath('happy-path', dir)).toBe(join(dir, 'happy-path.json'));
    });
  });

  it('prefers an existing file over a baseline with the same name', async () => {
    await withBaselineDir(async (dir) => {
      await writeFile(join(dir, 'package.json.json'), '{}');
      expect(await resolveBaselinePath('package.json', dir)).toBe('package.json');
    });
  });

  it('passes on errors other than a missing file', async () => {
    await expect(resolveBaselinePath('bad\0name')).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
  });

  it('reports a path below a file as not found', async () => {
    await withBaselineDir(async (dir) => {
      await expect(resolveBaselinePath('package.json/foo', dir)).rejects.toThrow(
        'Baseline "package.json/foo" not found: no trace file at package.json/foo.',
      );
    });
  });

  it.each(['../other', './other', 'team/other'])('never swaps the path %s for a file below the baseline directory', async (path) => {
    await withBaselineDir(async (root) => {
      const dir = join(root, 'baselines');
      await mkdir(join(dir, 'team'), { recursive: true });
      await writeFile(join(dir, `${path}.json`), '{}');

      await expect(resolveBaselinePath(path, dir)).rejects.toThrow(`Baseline "${path}" not found: no trace file at ${path}.`);
    });
  });

  it('names both places it looked when nothing matches', async () => {
    await withBaselineDir(async (dir) => {
      await expect(resolveBaselinePath('missing', dir)).rejects.toThrow(
        `Baseline "missing" not found: no trace file at missing or ${join(dir, 'missing.json')}.`,
      );
    });
  });
});

describe('resolveRunDir', () => {
  const original = process.env.AGENTREC_RUN_DIR;
  afterEach(() => {
    if (original === undefined) delete process.env.AGENTREC_RUN_DIR;
    else process.env.AGENTREC_RUN_DIR = original;
  });

  it('prefers an explicit dir over the env var', () => {
    process.env.AGENTREC_RUN_DIR = '/env/dir';
    expect(resolveRunDir('/explicit/dir')).toBe('/explicit/dir');
  });

  it('falls back to the env var when no explicit dir is given', () => {
    process.env.AGENTREC_RUN_DIR = '/env/dir';
    expect(resolveRunDir()).toBe('/env/dir');
  });

  it('falls back to the default when the env var is empty', () => {
    process.env.AGENTREC_RUN_DIR = '';
    expect(resolveRunDir()).toBe(DEFAULT_RUN_DIR);
  });
});

describe('index exports', () => {
  it('exports baseline and storage helpers from root index', async () => {
    const index = await import('../src/index.js');
    expect(typeof index.saveBaseline).toBe('function');
    expect(typeof index.baselinePath).toBe('function');
    expect(typeof index.listBaselineNames).toBe('function');
    expect(typeof index.listTraces).toBe('function');
    expect(typeof index.resolveRunDir).toBe('function');
    expect(typeof index.latestTracePath).toBe('function');
    expect(typeof index.createMcpInterceptor).toBe('function');
    expect(typeof index.McpProxy).toBe('function');
    expect(index.DEFAULT_BASELINE_DIR).toBe('.agentrec/baselines');
    expect(index.DEFAULT_RUN_DIR).toBe('.agentrec/runs');
  });
});
