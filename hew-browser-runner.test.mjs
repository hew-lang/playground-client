import assert from 'node:assert/strict';
import test from 'node:test';

import { HewPlaygroundClient } from './dist/hew-playground-client.js';
import { formatDiagnostics, HewBrowserRunner, isNativeOnly } from './dist/hew-browser-runner.js';

// The smallest valid WebAssembly module.
const EMPTY_WASM = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
const COMPILED = {
  success: true,
  module: Buffer.from(EMPTY_WASM).toString('base64'),
  diagnostics: [],
  used_files: [],
  compiler_version: '0.15.0',
  elapsed_ms: 3,
  cached: false,
};

function diagnostic(overrides = {}) {
  return {
    code: 'E_TYPE_MISMATCH',
    severity: 'error',
    file: 'program.hew',
    span: { start_line: 2, start_col: 5, end_line: 2, end_col: 6, start_byte: 9, end_byte: 10 },
    message: 'type mismatch',
    notes: [],
    help: [],
    ...overrides,
  };
}

/** A runner whose server, worker and program are all scripted. */
function harness(t, { compiled = COMPILED, program = () => ({ status: 'exited', exitCode: 0 }), runtimeStatus = () => 200 } = {}) {
  const seen = { requests: [], runtimes: [], options: [], started: 0, terminated: 0 };
  t.mock.method(globalThis, 'fetch', async (url) => {
    seen.runtimes.push(String(url));
    return new Response(EMPTY_WASM, { status: runtimeStatus(), headers: { 'content-type': 'application/wasm' } });
  });
  const client = new HewPlaygroundClient({
    baseUrl: 'https://playground.example',
    fetch: async (url, init) => {
      seen.requests.push([url, init.body && JSON.parse(init.body)]);
      const body = url.endsWith('/api/versions')
        ? { default_version: '0.15.0', available_versions: ['0.15.0'] }
        : compiled;
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    },
  });
  const runner = new HewBrowserRunner({
    client,
    timeLimitMs: 2_000,
    createWorker: () => {
      seen.started += 1;
      return { addEventListener() {}, terminate() { seen.terminated += 1; } };
    },
    runInWorker: (_worker, options, sinks) => {
      seen.options.push(options);
      let cancel;
      const stopped = new Promise((resolve) => {
        cancel = () => resolve({ status: 'cancelled', exitCode: null, error: 'cancelled' });
      });
      return { result: Promise.race([stopped, program(sinks)]), cancel };
    },
  });
  return { runner, seen };
}

const bytes = (text) => new TextEncoder().encode(text);

test('runs the compiled module with the runtime of the compiler that built it', async (t) => {
  const { runner, seen } = harness(t, {
    program: ({ stdout }) => {
      // A character split across two writes.
      const text = bytes('é\n');
      stdout(text.slice(0, 1));
      stdout(text.slice(1));
      return { status: 'exited', exitCode: 0 };
    },
  });
  const result = await runner.run('fn main() {}', { stdin: 'in', seed: 4 });

  assert.deepEqual(result, {
    success: true, status: 'ok', stdout: 'é\n', stderr: '', exit_code: 0,
    diagnostics: [], failure: '', compiler_version: '0.15.0',
  });
  assert.deepEqual(seen.requests, [['https://playground.example/api/compile', { source: 'fn main() {}' }]]);
  assert.deepEqual(seen.runtimes, ['https://playground.example/api/runtime/0.15.0']);
  assert.equal(seen.options[0].stdin, 'in');
  assert.equal(seen.options[0].seed, 4);
  assert.equal(seen.options[0].timeLimitMs, 2_000);
});

test('builds a program with its modules once and runs it with different input', async (t) => {
  const { runner, seen } = harness(t, { compiled: { ...COMPILED, used_files: ['user/nav.hew'] } });
  const modules = [{ path: 'user/nav.hew', source: 'pub fn go() {}' }, { path: 'user/spare.hew', source: '' }];
  const build = await runner.build('import user.nav;', { modules });
  assert.deepEqual(build.used_files, ['user/nav.hew']);
  assert.equal(build.failure, '');
  for (const stdin of ['a', 'a\nb']) await runner.runCompiled(build.program, { stdin });

  assert.deepEqual(seen.requests, [['https://playground.example/api/compile', { source: 'import user.nav;', files: modules }]]);
  assert.deepEqual(seen.options.map(({ stdin }) => stdin), ['a', 'a\nb']);
});

test('runs a module compiled ahead of time without the server', async (t) => {
  const { runner, seen } = harness(t);
  const empty = new WebAssembly.Module(EMPTY_WASM);
  runner.prepareWorker();
  const result = await runner.runCompiled({ runtime: empty, program: empty, compilerVersion: '0.15.0' }, { stdin: 'in' });

  assert.equal(result.status, 'ok');
  assert.equal(result.compiler_version, '0.15.0');
  assert.equal(seen.options[0].stdin, 'in');
  assert.deepEqual([seen.requests, seen.runtimes], [[], []]);
  // The prepared worker ran it, and another now waits for the next run.
  assert.deepEqual([seen.started, seen.terminated], [2, 1]);
});

test('prepare downloads the runtime once, for every later run', async (t) => {
  const { runner, seen } = harness(t);
  await runner.prepare();
  await runner.run('a');
  await runner.run('b');
  assert.equal(seen.runtimes.length, 1);
  // One worker per run, and one waiting for the next.
  assert.equal(seen.started, 3);
  assert.equal(seen.terminated, 2);
});

test('a failed runtime download is reported and tried again by the next run', async (t) => {
  let status = 503;
  const { runner, seen } = harness(t, { runtimeStatus: () => status });
  await runner.prepare();
  await assert.rejects(runner.run('a'), /could not be downloaded \(HTTP 503\)/);
  status = 200;
  assert.equal((await runner.run('a')).status, 'ok');
  assert.equal(seen.runtimes.length, 3);
});

test('compile errors are shown without running anything or repeating warnings', async (t) => {
  const { runner, seen } = harness(t, {
    compiled: {
      success: false,
      diagnostics: [diagnostic(), diagnostic({ severity: 'warning', message: 'unused' })],
      compiler_version: '0.15.0',
      elapsed_ms: 1,
      cached: false,
    },
  });
  const result = await runner.run('bad');
  assert.equal(result.status, 'compile_error');
  assert.equal(result.failure, 'Line 2, column 5: type mismatch');
  assert.equal(result.diagnostics.length, 2);
  assert.equal(seen.options.length, 0);
});

test('a compile failure without diagnostics keeps the server\'s reason', async (t) => {
  const { runner } = harness(t, {
    compiled: { success: false, diagnostics: [], error: 'Compilation timed out', elapsed_ms: 1, cached: false },
  });
  assert.equal((await runner.run('slow')).failure, 'Compilation timed out');
});

test('each way a program can stop has its own status and explanation', async (t) => {
  for (const [end, stderr, status, failure] of [
    [{ status: 'exited', exitCode: 3 }, '', 'failed', 'Program exited with status 3.'],
    [{ status: 'exited', exitCode: 1 }, 'hew: failure: DivideByZero\n', 'failed', 'hew: failure: DivideByZero'],
    [{ status: 'budget', exitCode: null, error: 'time budget exceeded' }, '', 'time_limit', 'Stopped after 2 seconds. Check for an endless loop.'],
    [{ status: 'budget', exitCode: null, error: 'output budget exceeded' }, 'so far\n', 'output_limit', 'so far\nStopped because the program printed too much.'],
    [{ status: 'trapped', exitCode: null, error: 'Maximum call stack size exceeded' }, '', 'trapped', 'The program stopped: Maximum call stack size exceeded.'],
  ]) {
    const { runner } = harness(t, {
      program: (sinks) => {
        sinks.stderr(bytes(stderr));
        return end;
      },
    });
    const result = await runner.run('x');
    assert.equal(result.success, false);
    assert.equal(result.status, status);
    assert.equal(result.failure, failure);
    t.mock.restoreAll();
  }
});

test('aborting stops the program and its worker', async (t) => {
  const running = Promise.withResolvers();
  const { runner, seen } = harness(t, {
    program: () => {
      running.resolve();
      return new Promise(() => {});
    },
  });
  const controller = new AbortController();
  const result = runner.run('loop', { signal: controller.signal });
  await running.promise;
  controller.abort();
  assert.equal((await result).status, 'cancelled');
  assert.equal(seen.terminated, 1);
  assert.equal((await runner.run('x', { signal: controller.signal })).status, 'cancelled');
  assert.equal(seen.requests.length, 1);
});

test('a program can be used while it runs', async (t) => {
  const finish = Promise.withResolvers();
  const { runner } = harness(t, {
    program: async ({ stdout, onListen }) => {
      await null; // a worker's messages come later
      stdout(bytes('é\n').subarray(0, 1));
      stdout(bytes('é\n').subarray(1));
      onListen(8080, true);
      onListen(9090, true);
      onListen(8080, false);
      await finish.promise;
      return { status: 'exited', exitCode: 0 };
    },
  });
  const output = [];
  const ports = [];
  const result = runner.run('serve', {
    onOutput: (text, stream) => output.push([stream, text]),
    onListen: (open) => { ports.push(open); if (ports.length === 3) finish.resolve(); },
  });
  await finish.promise;
  assert.deepEqual(output, [['stdout', 'é\n']]);
  assert.deepEqual(ports, [[8080], [8080, 9090], [9090]]);
  assert.equal((await result).stdout, 'é\n');
});

test('diagnostics carry their place, notes and help', () => {
  const elsewhere = { ...diagnostic().span, start_line: 7 };
  assert.equal(formatDiagnostics([
    diagnostic({
      notes: [
        { message: 'declared here', span: { ...diagnostic().span, start_line: 1 } },
        { message: 'and here', file: 'std/io.hew', span: elsewhere },
        { message: 'no place' },
      ],
      help: ['use i64'],
    }),
    diagnostic({ message: 'whole program', span: { ...diagnostic().span, start_line: 0 } }),
  ]), [
    'Line 2, column 5: type mismatch',
    'Note: Line 1, column 5: declared here',
    'Note: std/io.hew, line 7, column 5: and here',
    'Note: no place',
    'Help: use i64',
    '',
    'whole program',
  ].join('\n'));
});

test('only programs whose every error is a missing browser capability are native-only', () => {
  const unsupported = diagnostic({ code: 'E_TARGET_UNSUPPORTED' });
  const warning = diagnostic({ severity: 'warning', code: 'UnusedVariable' });
  for (const [status, diagnostics, expected] of [
    ['compile_error', [unsupported, warning], true],
    ['compile_error', [unsupported, diagnostic()], false],
    ['compile_error', [], false],
    ['ok', [warning], false],
  ]) {
    assert.equal(isNativeOnly({ status, diagnostics }), expected);
  }
});
