/**
 * Compiles Hew, runs its tests and answers the editor in the page, with
 * `@hew-lang/browser-compiler` in one background worker.
 *
 * It also answers the calls that `HewBrowserRunner` makes on a playground
 * client, so a page that passes one to the runner sends no program to a server.
 */

import { formatDiagnostics, type CompiledSource } from './hew-browser-runner.js';
import type {
  CompileDiagnostic,
  CompileDiagnosticSpan,
  CompileRequest,
  ModuleFile,
  TestFinishedEvent,
  VersionsResponse,
} from './hew-playground-client.js';
import type {
  CompilerDiagnostic,
  CompilerQuestion,
  CompilerReply,
  CompilerResult,
  EditorFunctions,
  Project,
} from './hew-compiler-service.js';

export interface BrowserCompilerOptions {
  /** Starts a worker that calls `serveCompiler`. */
  createWorker: () => Worker;
  /** Where the page serves `hew_runtime.wasm` of `@hew-lang/browser-compiler`. */
  runtimeUrl: string;
  /** The version of the package. */
  compilerVersion: string;
  /** Gives up on an answer after this long. Defaults to 10 seconds. The tests of
   *  a program have their own limits. */
  timeLimitMs?: number;
}

/** The compiler could not start, or stopped on its own; the program may be fine. */
export class CompilerUnavailableError extends Error {
  override name = 'CompilerUnavailableError';
}

export interface BrowserTestRequest {
  source: string;
  /** Modules that the source can import. */
  files?: ModuleFile[];
  /** Run only the test function with this name. */
  test?: string;
  /** Repeat a run: the `report.seed` of an earlier result. */
  seed?: string;
}

export interface BrowserTestOptions {
  /** Called as each test finishes. */
  onTest?: (test: TestFinishedEvent) => void;
  /** Stops the run; the tests that finished keep their results. */
  signal?: AbortSignal;
}

export interface BrowserTestResult {
  tests: TestFinishedEvent[];
  diagnostics: CompileDiagnostic[];
  /** Why no tests ran, ready to show; empty when the source compiled. */
  failure: string;
}

/** The server compiles the submitted source under this name. */
const ENTRY = 'program.hew';
const DEFAULT_TIME_LIMIT_MS = 10_000;

export class BrowserCompiler {
  private readonly options: BrowserCompilerOptions;
  private service: Service | null = null;

  constructor(options: BrowserCompilerOptions) {
    this.options = options;
  }

  /** Start the compiler before the first run, so the run does not wait for it.
   *  A failure is tried again by the next call. */
  async prepare(): Promise<void> {
    await this.start().started;
  }

  /** Give back the compiler's memory once it has answered what was asked, for
   *  instance when an app goes to the background. The next call starts it
   *  again. */
  async stop(): Promise<void> {
    const service = this.service;
    this.service = null;
    await service?.finish();
  }

  /** Throws `CompilerUnavailableError` when the compiler itself fails. */
  async compile(request: CompileRequest | string): Promise<CompiledSource> {
    const { source, files } = typeof request === 'string' ? { source: request } : request;
    const sources = sourceMap(source, files);
    const result = await this.ask<CompilerResult>({ compile: project(sources) });
    return {
      success: result.bytes !== undefined,
      ...(result.bytes ? { module: result.bytes } : {}),
      diagnostics: result.diagnostics.map((diagnostic) => located(diagnostic, sources)),
      used_files: result.used_files,
      compiler_version: this.options.compilerVersion,
    };
  }

  /** Runs the `#[test]` functions in a source. Throws `CompilerUnavailableError`
   *  when the compiler itself fails. */
  async test(
    { source, files, test: name, seed }: BrowserTestRequest,
    { onTest, signal }: BrowserTestOptions = {},
  ): Promise<BrowserTestResult> {
    const sources = sourceMap(source, files);
    const tests: TestFinishedEvent[] = [];
    const found = await this.ask<CompilerDiagnostic[]>(
      {
        test: project(sources),
        ...(name === undefined ? {} : { name }),
        ...(seed === undefined ? {} : { seed }),
      },
      {
        ...(signal ? { signal } : {}),
        onTest: (test) => {
          tests.push(test);
          onTest?.(test);
        },
      },
    );
    const diagnostics = found.map((diagnostic) => located(diagnostic, sources));
    return {
      tests,
      diagnostics,
      failure: formatDiagnostics(diagnostics.filter(({ severity }) => severity === 'error')),
    };
  }

  /**
   * Call an editor function of the compiler, such as `hover`. Resolves to its
   * parsed JSON, in which positions are UTF-8 byte offsets.
   */
  editor<Name extends keyof EditorFunctions>(name: Name, ...args: Parameters<EditorFunctions[Name]>): Promise<any> {
    return this.ask({ editor: name, args });
  }

  runtimeUrl(): string {
    return this.options.runtimeUrl;
  }

  /** Starts the compiler and names the one version it has. */
  async listVersions(): Promise<VersionsResponse> {
    await this.prepare();
    const version = this.options.compilerVersion;
    return { default_version: version, available_versions: [version] };
  }

  private ask<Value>(question: CompilerQuestion, options?: AskOptions): Promise<Value> {
    return this.start().ask(question, this.options.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS, options);
  }

  private start(): Service {
    this.service ??= new Service(this.options, (service) => {
      // A compiler that stopped cannot be used again; the next call starts another.
      if (this.service === service) this.service = null;
    });
    return this.service;
  }
}

interface AskOptions {
  onTest?: (test: TestFinishedEvent) => void;
  signal?: AbortSignal;
}

interface Question {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  onTest: AskOptions['onTest'];
  timer?: ReturnType<typeof setTimeout>;
}

/** One worker, from its start to its end. */
class Service {
  readonly started: Promise<void>;
  private readonly questions = new Map<number, Question>();
  private readonly worker: Worker | null = null;
  private readonly onStop: (service: Service) => void;
  private settleStart!: { resolve: () => void; reject: (error: Error) => void };
  private running = false;
  private stopped: Error | null = null;
  private nextId = 1;
  private whenIdle: (() => void) | null = null;

  constructor({ createWorker, runtimeUrl }: BrowserCompilerOptions, onStop: (service: Service) => void) {
    this.onStop = onStop;
    this.started = new Promise((resolve, reject) => { this.settleStart = { resolve, reject }; });
    // Whoever asks something hears of the failure; a page may also never ask.
    this.started.catch(() => {});
    try {
      this.worker = createWorker();
      this.worker.onmessage = ({ data }: MessageEvent<CompilerReply>) => this.receive(data);
      this.worker.onerror = (event) => this.fail(event.message || 'Its worker could not load.');
      // The worker's script may have another base address than the page.
      this.worker.postMessage({ runtimeUrl: new URL(runtimeUrl, globalThis.location?.href).href });
    } catch (error) {
      // After the constructor, so that its owner already knows this service.
      queueMicrotask(() => this.fail(error instanceof Error ? error.message : String(error)));
    }
  }

  async ask(question: CompilerQuestion, limitMs: number, { onTest, signal }: AskOptions = {}): Promise<any> {
    await this.started;
    if (this.stopped) throw this.stopped;
    const id = this.nextId++;
    const cancel = () => this.worker!.postMessage({ cancel: id });
    try {
      return await new Promise((resolve, reject) => {
        this.questions.set(id, {
          resolve,
          reject,
          onTest,
          timer: setTimeout(() => this.fail(`It gave no answer for ${limitMs / 1000} seconds.`), limitMs),
        });
        this.worker!.postMessage({ id, ...question });
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
      });
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  /** Ends the worker once every question has its answer. */
  async finish(): Promise<void> {
    await this.started.catch(() => {});
    if (this.questions.size > 0) await new Promise<void>((resolve) => { this.whenIdle = resolve; });
    this.worker?.terminate();
  }

  private receive(reply: CompilerReply): void {
    if ('started' in reply) {
      this.running = true;
      this.settleStart.resolve();
      return;
    }
    if ('dead' in reply) {
      this.fail(reply.dead);
      return;
    }
    const question = this.questions.get(reply.id);
    if (!question) return;
    if ('event' in reply) {
      // From here on each test has its own time limit.
      if (reply.event.event === 'run_started') clearTimeout(question.timer);
      if (reply.event.event === 'test_finished') question.onTest?.(reply.event);
      return;
    }
    clearTimeout(question.timer);
    this.questions.delete(reply.id);
    if ('failure' in reply) question.reject(new Error(reply.failure));
    else question.resolve(reply.value);
    if (this.questions.size === 0) this.whenIdle?.();
  }

  private fail(reason: string): void {
    if (this.stopped) return;
    const problem = this.running ? 'stopped' : 'could not start';
    this.stopped = new CompilerUnavailableError(`The Hew compiler ${problem} in this browser. ${reason}`);
    this.worker?.terminate();
    this.onStop(this);
    this.settleStart.reject(this.stopped);
    for (const { reject, timer } of this.questions.values()) {
      clearTimeout(timer);
      reject(this.stopped);
    }
    this.questions.clear();
    this.whenIdle?.();
  }
}

function sourceMap(source: string, files: ModuleFile[] = []): Map<string, string> {
  return new Map([[ENTRY, source], ...files.map(({ path, source: text }) => [path, text] as const)]);
}

function project(sources: Map<string, string>): Project {
  const documents = new Map(sources);
  for (const path of sources.keys()) {
    // As on the server, each directory is a package, so its modules can import each other.
    const [name, ...rest] = path.split('/');
    if (rest.length > 0) documents.set(`${name}/hew.toml`, `[package]\nname = "${name}"\n`);
  }
  return { entry: ENTRY, paths: [...documents.keys()], contents: [...documents.values()] };
}

/** The compiler reports UTF-8 byte offsets; clients show lines and columns. */
function located(
  { span, notes, suggestions, kind, source_module, ...rest }: CompilerDiagnostic,
  sources: Map<string, string>,
): CompileDiagnostic {
  const file = source_module ?? ENTRY;
  return {
    ...rest,
    code: kind,
    file,
    span: lineColumns(sources.get(file), span),
    notes: notes.map((note) => {
      const noteFile = note.source_module ?? file;
      return { message: note.message, file: noteFile, span: lineColumns(sources.get(noteFile), note.span) };
    }),
    help: suggestions,
  };
}

function lineColumns(source: string | undefined, { start, end }: { start: number; end: number }): CompileDiagnosticSpan {
  if (source === undefined || (start === 0 && end === 0)) {
    return { start_line: 0, start_col: 0, end_line: 0, end_col: 0, start_byte: 0, end_byte: 0 };
  }
  const bytes = new TextEncoder().encode(source);
  const at = (offset: number): [number, number] => {
    const lines = new TextDecoder().decode(bytes.subarray(0, offset)).split('\n');
    return [lines.length, [...lines[lines.length - 1]!].length + 1];
  };
  const [start_line, start_col] = at(start);
  const [end_line, end_col] = at(end);
  return { start_line, start_col, end_line, end_col, start_byte: start, end_byte: end };
}
