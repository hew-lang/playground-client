/**
 * The worker side of `BrowserCompiler`: compiles programs, runs tests and
 * answers the editor away from the page's own thread, so typing stays smooth.
 *
 * Each page writes the worker's file itself, because how a worker finds its
 * packages depends on the page's bundler; the README has one to copy.
 */

import type { RunInWorker } from './hew-browser-runner.js';
import type { TestEvent } from './hew-playground-client.js';

interface Span {
  start: number;
  end: number;
}

interface Note {
  span: Span;
  message: string;
  source_module?: string;
}

/** A diagnostic of `@hew-lang/browser-compiler`. Positions are UTF-8 byte offsets. */
export interface CompilerDiagnostic extends Note {
  severity: 'warning' | 'error';
  channel: string;
  kind: string;
  notes: Note[];
  suggestions: string[];
}

export interface CompilerResult {
  diagnostics: CompilerDiagnostic[];
  bytes?: Uint8Array;
  used_files: string[];
}

/** The editor functions of `@hew-lang/browser-compiler`. Each returns JSON, and
 *  offsets are UTF-8 byte offsets. */
export interface EditorFunctions {
  analyze(source: string): string;
  /** `diagnostics` is the JSON of the diagnostics that `analyze` gave. */
  code_actions(source: string, diagnostics: string): string;
  complete(source: string, offset: number): string;
  document_symbols(source: string): string;
  find_references(source: string, offset: number): string;
  folding_ranges(source: string): string;
  format_source(source: string): string;
  goto_definition(source: string, offset: number): string;
  hover(source: string, offset: number): string;
  inlay_hints(source: string): string;
  prepare_rename(source: string, offset: number): string;
  rename(source: string, offset: number, name: string): string;
  semantic_tokens(source: string): string;
  signature_help(source: string, offset: number): string;
}

interface TestSuite {
  free(): void;
  readonly diagnostics: CompilerDiagnostic[];
  run(options: {
    runtime: WebAssembly.Module;
    runInWorker: any;
    createWorker: () => Worker;
    signal: AbortSignal;
    onEvent: (event: any) => void;
  }): Promise<unknown>;
}

/** The parts of `@hew-lang/browser-compiler` that the worker uses. */
export interface CompilerPackage extends EditorFunctions {
  Compiler: new (runtime: Uint8Array) => {
    warm_up(): void;
    compile_project(entry: string, paths: string[], contents: string[]): CompilerResult;
    compile_tests(paths: string[], contents: string[], options: { paths: string[]; seed?: string }): TestSuite;
  };
}

export interface CompilerServiceOptions {
  /** `@hew-lang/browser-compiler`. */
  compiler: CompilerPackage;
  /** Loads the package's `compiler.wasm`, by calling its default export. */
  init: () => Promise<unknown>;
  /** `runInWorker` from `@hew-lang/wasm-host`, for tests. */
  runInWorker: RunInWorker;
  /** Starts a worker from `@hew-lang/wasm-host/worker`, for tests. */
  createWorker: () => Worker;
}

export interface Project {
  entry: string;
  paths: string[];
  contents: string[];
}

/** What a page can ask for. */
export type CompilerQuestion =
  | { compile: Project }
  /** Runs the tests of the entry, or only `name`. */
  | { test: Project; name?: string; seed?: string }
  | { editor: keyof EditorFunctions; args: Parameters<EditorFunctions[keyof EditorFunctions]> };

export type CompilerMessage =
  /** Always the first. */
  | { runtimeUrl: string }
  | CompilerQuestion & { id: number }
  | { cancel: number };

export type CompilerReply =
  /** The compiler is ready, or could not start. */
  | { started: true }
  | { dead: string }
  | { id: number; event: TestEvent }
  | { id: number; value: unknown }
  | { id: number; failure: string };

/** Answers the questions of a `BrowserCompiler` on this worker. */
export function serveCompiler({ compiler, init, runInWorker, createWorker }: CompilerServiceOptions): void {
  const reply = (message: CompilerReply) => globalThis.postMessage(message);
  const testRuns = new Map<number, AbortController>();

  async function start(runtimeUrl: string) {
    const [response] = await Promise.all([fetch(runtimeUrl), init()]);
    if (!response.ok) throw new Error(`The Hew runtime could not be downloaded (HTTP ${response.status}).`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const instance = new compiler.Compiler(bytes);
    instance.warm_up();
    let runtime: Promise<WebAssembly.Module> | undefined;
    return { instance, runtime: () => (runtime ??= WebAssembly.compile(bytes)) };
  }

  let started: ReturnType<typeof start>;

  async function test(id: number, { test: { entry, paths, contents }, name, seed }: Extract<CompilerQuestion, { test: Project }>) {
    const { instance, runtime } = await started;
    const controller = new AbortController();
    testRuns.set(id, controller);
    let suite: TestSuite | undefined;
    try {
      suite = instance.compile_tests(paths, contents, {
        paths: [name === undefined ? entry : `${entry}::${name}`],
        ...(seed === undefined ? {} : { seed }),
      });
      await suite.run({
        runtime: await runtime(),
        runInWorker,
        createWorker,
        signal: controller.signal,
        onEvent: (event) => reply({ id, event }),
      });
      return suite.diagnostics;
    } finally {
      testRuns.delete(id);
      suite?.free();
    }
  }

  async function answer(message: CompilerQuestion & { id: number }): Promise<unknown> {
    if ('test' in message) return test(message.id, message);
    const { instance } = await started;
    if ('compile' in message) {
      const { entry, paths, contents } = message.compile;
      return instance.compile_project(entry, paths, contents);
    }
    // Without an offset nothing takes its place: `analyze` would read it as its files.
    const ask = compiler[message.editor] as (...args: unknown[]) => string;
    return JSON.parse(ask(...message.args) || 'null');
  }

  globalThis.onmessage = async ({ data }: MessageEvent<CompilerMessage>) => {
    if ('runtimeUrl' in data) {
      started = start(data.runtimeUrl);
      started.then(() => reply({ started: true }), (error) => reply({ dead: describe(error) }));
      return;
    }
    if ('cancel' in data) {
      testRuns.get(data.cancel)?.abort();
      return;
    }
    try {
      reply({ id: data.id, value: await answer(data) });
    } catch (error) {
      // A trap leaves the compiler's memory in an unknown state.
      reply(error instanceof WebAssembly.RuntimeError || error instanceof RangeError
        ? { dead: describe(error) }
        : { id: data.id, failure: describe(error) });
    }
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
