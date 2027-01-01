import assert from 'node:assert/strict';
import test from 'node:test';

import { BrowserCompiler, CompilerUnavailableError } from './dist/hew-browser-compiler.js';
import { HewBrowserRunner, isNativeOnly } from './dist/hew-browser-runner.js';
import { serveCompiler } from './dist/hew-compiler-service.js';

// The smallest valid WebAssembly module.
const EMPTY_WASM = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
const BUILT = { diagnostics: [], bytes: EMPTY_WASM, used_files: [] };

/**
 * A `BrowserCompiler` whose workers run the real service around a scripted
 * compiler. `compile` receives the project's files by path.
 */
function harness(t, compile, { runtimeStatus = () => 200, tests, editor, ...options } = {}) {
  const seen = { started: 0, terminated: 0 };
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(EMPTY_WASM, { status: runtimeStatus(), headers: { 'content-type': 'application/wasm' } }));
  const project = (paths, contents) => Object.fromEntries(paths.map((path, index) => [path, contents[index]]));
  const compiler = new BrowserCompiler({
    runtimeUrl: 'https://page.example/hew_runtime.wasm',
    compilerVersion: '0.16.0',
    createWorker: () => {
      seen.started += 1;
      const worker = { terminate() { seen.terminated += 1; worker.gone = true; } };
      globalThis.postMessage = (data) => { if (!worker.gone) worker.onmessage({ data: structuredClone(data) }); };
      serveCompiler({
        init: async () => {},
        runInWorker() {},
        createWorker() {},
        compiler: {
          ...editor,
          Compiler: class {
            warm_up() {}
            compile_project(entry, paths, contents) { return compile(project(paths, contents), entry); }
            compile_tests(paths, contents, options) { return { free() {}, ...tests(project(paths, contents), options) }; }
          },
        },
      });
      const serve = globalThis.onmessage;
      worker.postMessage = (data) => void serve({ data: structuredClone(data) });
      return worker;
    },
    ...options,
  });
  t.after(() => { delete globalThis.onmessage; delete globalThis.postMessage; });
  return { compiler, seen };
}

test('a runner compiles and runs with it in place of a server', async (t) => {
  const { compiler, seen } = harness(t, (files) => {
    assert.deepEqual(files, {
      'program.hew': 'import user.nav;',
      'user/nav.hew': 'pub fn go() {}',
      // Modules of one directory can import each other only inside a package.
      'user/hew.toml': '[package]\nname = "user"\n',
    });
    return { ...BUILT, used_files: ['user/nav.hew'] };
  });
  const runner = new HewBrowserRunner({
    client: compiler,
    createWorker: () => ({ addEventListener() {}, terminate() {} }),
    runInWorker: (_worker, { program }, { stdout }) => {
      assert.ok(program instanceof WebAssembly.Module);
      stdout(new TextEncoder().encode('MOVE\n'));
      return { result: Promise.resolve({ status: 'exited', exitCode: 0 }), cancel() {} };
    },
  });
  await runner.prepare();
  assert.equal(seen.started, 1);
  const modules = [{ path: 'user/nav.hew', source: 'pub fn go() {}' }];
  assert.deepEqual((await runner.build('import user.nav;', { modules })).used_files, ['user/nav.hew']);
  const result = await runner.run('import user.nav;', { modules });
  assert.equal(result.stdout, 'MOVE\n');
  assert.equal(result.compiler_version, '0.16.0');
  assert.equal(seen.started, 1);
});

test('places diagnostics by line and character in the file they are about', async (t) => {
  const { compiler } = harness(t, () => ({
    diagnostics: [{
      severity: 'error', channel: 'user', kind: 'E_X', message: 'wrong', source_module: 'user/nav.hew',
      // "é🐦" takes six bytes and two characters.
      span: { start: 8, end: 9 },
      notes: [
        { message: 'here', source_module: 'program.hew', span: { start: 3, end: 4 } },
        { message: 'in std', source_module: 'std/io.hew', span: { start: 3, end: 4 } },
      ],
      suggestions: ['try this'],
    }],
    used_files: [],
  }));
  const { success, module, diagnostics: [diagnostic] } = await compiler.compile({
    source: 'a\nbcd', files: [{ path: 'user/nav.hew', source: 'x\né🐦z' }],
  });
  assert.equal(success, false);
  assert.equal(module, undefined);
  assert.equal(diagnostic.code, 'E_X');
  assert.deepEqual(diagnostic.help, ['try this']);
  const place = ({ file, span }) => [file, span.start_line, span.start_col];
  assert.deepEqual(place(diagnostic), ['user/nav.hew', 2, 3]);
  assert.deepEqual(diagnostic.notes.map(place), [['program.hew', 2, 2], ['std/io.hew', 0, 0]]);
});

test('keeps the answers of overlapping compiles apart', async (t) => {
  const { compiler, seen } = harness(t, (files) => ({ ...BUILT, used_files: [files['program.hew']] }));
  const answers = await Promise.all(['a', 'b', 'c'].map((source) => compiler.compile(source)));
  assert.deepEqual(answers.map(({ used_files }) => used_files), [['a'], ['b'], ['c']]);
  assert.equal(seen.started, 1);
});

test('starts another compiler after one crashed or took too long', async (t) => {
  let fail = true;
  const { compiler, seen } = harness(t, () => {
    if (fail) throw new WebAssembly.RuntimeError('unreachable');
    return BUILT;
  });
  await assert.rejects(compiler.compile('a'), (error) =>
    error instanceof CompilerUnavailableError && /stopped in this browser\. unreachable/.test(error.message));
  fail = false;
  assert.equal((await compiler.compile('a')).success, true);
  assert.deepEqual([seen.started, seen.terminated], [2, 1]);

  const { compiler: slow } = harness(t, () => BUILT, {
    timeLimitMs: 5,
    createWorker: () => {
      const worker = { terminate() {}, postMessage() {} };
      queueMicrotask(() => worker.onmessage({ data: { started: true } }));
      return worker;
    },
  });
  await assert.rejects(slow.compile('a'), /gave no answer for 0\.005 seconds/);
});

test('retries a runtime that could not be downloaded', async (t) => {
  let status = 503;
  const { compiler } = harness(t, () => BUILT, { runtimeStatus: () => status });
  await assert.rejects(compiler.prepare(), /could not start in this browser\. .*HTTP 503/);
  status = 200;
  assert.equal((await compiler.compile('a')).success, true);
});

test('gives back the compiler after the compiles asked for, and starts it again', async (t) => {
  const { compiler, seen } = harness(t, () => BUILT);
  const before = compiler.compile('a');
  await compiler.stop();
  assert.equal((await before).success, true);
  assert.deepEqual([seen.started, seen.terminated], [1, 1]);
  assert.equal((await compiler.compile('b')).success, true);
  assert.equal(seen.started, 2);
});

test('runs tests, one by one, and says why none could run', async (t) => {
  const finished = (name) => ({ event: 'test_finished', identity: `program.hew::${name}`, outcome: 'passed' });
  const asked = [];
  const { compiler } = harness(t, () => BUILT, {
    timeLimitMs: 20,
    tests: (files, options) => {
      asked.push(options);
      if (files['program.hew'] === 'bad') {
        return {
          diagnostics: [{ severity: 'error', channel: 'user', kind: 'E_X', message: 'wrong', span: { start: 0, end: 1 }, notes: [], suggestions: [] }],
          run: async () => {},
        };
      }
      return {
        diagnostics: [],
        async run({ onEvent, signal }) {
          onEvent({ event: 'run_started', tests: 2 });
          onEvent(finished('first'));
          // Tests may take longer than the limit on the compiler.
          await new Promise((resolve) => setTimeout(resolve, 40));
          if (!signal.aborted) onEvent(finished('second'));
        },
      };
    },
  });
  const live = [];
  const all = await compiler.test({ source: 'good' }, { onTest: (test) => live.push(test.identity) });
  assert.deepEqual(live, ['program.hew::first', 'program.hew::second']);
  assert.deepEqual([all.tests.length, all.failure], [2, '']);
  await compiler.test({ source: 'good', test: 'first', seed: '7' });
  assert.deepEqual(asked, [{ paths: ['program.hew'] }, { paths: ['program.hew::first'], seed: '7' }]);

  const controller = new AbortController();
  const stopped = compiler.test({ source: 'good' }, { signal: controller.signal, onTest: () => controller.abort() });
  assert.equal((await stopped).tests.length, 1);

  const bad = await compiler.test({ source: 'bad' });
  assert.deepEqual([bad.tests, bad.failure], [[], 'Line 1, column 1: wrong']);
});

test('answers the editor, and survives a question it refuses', async (t) => {
  const { compiler, seen } = harness(t, () => BUILT, {
    editor: {
      hover: (source, offset) => JSON.stringify({ contents: source.slice(offset) }),
      goto_definition: () => 'null',
      analyze: (...args) => JSON.stringify(args.length),
      rename: () => { throw new Error('not a name'); },
    },
  });
  assert.deepEqual(await compiler.editor('hover', 'let x', 4), { contents: 'x' });
  assert.equal(await compiler.editor('goto_definition', 'let x', 4), null);
  assert.equal(await compiler.editor('analyze', 'let x'), 1);
  await assert.rejects(compiler.editor('rename', 'let x'), (error) =>
    error.message === 'not a name' && !(error instanceof CompilerUnavailableError));
  assert.equal(seen.started, 1);
});

test('calls a program native-only when a browser cannot build it', () => {
  const result = (...diagnostics) => ({
    status: 'compile_error',
    diagnostics: diagnostics.map((channel) => ({ severity: 'error', code: 'CodegenError', channel })),
  });
  assert.equal(isNativeOnly(result('limitation')), true);
  assert.equal(isNativeOnly(result('limitation', 'user')), false);
});
