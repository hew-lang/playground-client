/**
 * Runs Hew programs in the page.
 *
 * The playground server, or a `BrowserCompiler` in the page, compiles the source
 * to a small WebAssembly module, and the page runs that module on a worker
 * against the Hew runtime of the same compiler version. The program never runs
 * on the server.
 *
 * `@hew-lang/wasm-host` supplies the worker and `runInWorker`; pass both in,
 * because how a worker script is loaded depends on the page's bundler.
 */

import type {
  CompileDiagnostic,
  CompileDiagnosticSpan,
  CompileRequest,
  CompileResponse,
  HewPlaygroundClient,
  ModuleFile,
} from './hew-playground-client.js';

/** The parts of `runInWorker` in `@hew-lang/wasm-host` that a run uses. */
export type RunInWorker = (
  worker: Worker,
  options: {
    runtime: WebAssembly.Module;
    program: WebAssembly.Module;
    timeLimitMs: number;
    maxOutputBytes: number;
    stdin?: string | Uint8Array;
    files?: Record<string, string | Uint8Array>;
    seed?: number;
    live?: boolean;
  },
  sinks: {
    stdout: (bytes: Uint8Array) => void;
    stderr: (bytes: Uint8Array) => void;
    onListen?: (port: number, open: boolean) => void;
  },
) => {
  result: Promise<{
    status: 'exited' | 'trapped' | 'budget' | 'cancelled';
    exitCode: number | null;
    error?: string;
  }>;
  /** `@hew-lang/wasm-host` has this from 0.16.0. */
  request?: SendRequest;
  cancel: () => void;
};

export interface ProgramRequest {
  /** A port the program listens on. */
  port: number;
  method?: string;
  /** Path and query. */
  target?: string;
  headers?: [name: string, value: string][];
  body?: Uint8Array | string;
}

export interface ProgramAnswer {
  status: number;
  headers: [name: string, value: string][];
}

/** Sends an HTTP request to the running program. */
export type SendRequest = (
  request: ProgramRequest,
  options?: {
    onHead?: (head: ProgramAnswer) => void;
    /** Receives the body as it arrives; the answer's `body` is then empty. */
    onChunk?: (bytes: Uint8Array) => void;
    signal?: AbortSignal;
  },
) => Promise<ProgramAnswer & { body: Uint8Array }>;

/** A program that is already compiled, and the runtime it was linked against. */
export interface CompiledProgram {
  runtime: WebAssembly.Module;
  program: WebAssembly.Module;
  compilerVersion?: string;
}

export interface BrowserBuildOptions {
  /** Modules that the source can import. */
  modules?: ModuleFile[];
}

/** What the server made of a source. */
export interface BrowserBuild {
  /** Ready for `runCompiled`, or null when the source did not compile. */
  program: CompiledProgram | null;
  diagnostics: CompileDiagnostic[];
  /** Paths of the `modules` that the program uses. */
  used_files: string[];
  compiler_version?: string;
  /** Why there is no program, ready to show; empty when there is one. */
  failure: string;
}

/** What the runner uses of a compile's answer. */
export type CompiledSource = Pick<
  CompileResponse, 'success' | 'diagnostics' | 'used_files' | 'compiler_version' | 'error'
> & {
  /** The module's bytes, or their base64 text. */
  module?: string | Uint8Array;
};

/** What the runner needs to turn a source into a module. */
export type ProgramCompiler = Pick<HewPlaygroundClient, 'runtimeUrl' | 'listVersions'> & {
  compile(request: CompileRequest | string): Promise<CompiledSource>;
};

export interface BrowserRunnerOptions {
  /** Compiles programs: a playground client, or a `BrowserCompiler` to do it in
   *  the page. */
  client: ProgramCompiler;
  /** `runInWorker` from `@hew-lang/wasm-host`. */
  runInWorker: RunInWorker;
  /** Starts a worker from `@hew-lang/wasm-host/worker`. */
  createWorker: () => Worker;
  /** Stops a program this long after it starts. Defaults to 10 seconds. */
  timeLimitMs?: number;
  /** Stops a program that prints more than this. Defaults to 1 MiB. */
  maxOutputBytes?: number;
}

export interface BrowserRunOptions {
  /** Everything the program can read from standard input. */
  stdin?: string | Uint8Array;
  /** Files in the program's working directory while it runs. */
  files?: Record<string, string | Uint8Array>;
  /** Seeds the program's randomness. Runs repeat exactly by default. */
  seed?: number;
  /** Use the real clock and fresh randomness, so runs differ. */
  live?: boolean;
  /** Receives the output as the program prints it. */
  onOutput?: (text: string, stream: 'stdout' | 'stderr') => void;
  /** Called with the ports that the program listens on whenever they change.
   *  `send` answers from the program itself, and nothing leaves the page. Needs
   *  `@hew-lang/wasm-host` 0.16.0. */
  onListen?: (ports: number[], send: SendRequest) => void;
  /** Stops the run and settles it with status `cancelled`. */
  signal?: AbortSignal;
}

export type BrowserRunStatus =
  | 'ok'
  | 'compile_error'
  /** The program panicked or returned a nonzero exit status. */
  | 'failed'
  | 'trapped'
  | 'time_limit'
  | 'output_limit'
  | 'cancelled';

export interface BrowserRunResult {
  success: boolean;
  status: BrowserRunStatus;
  stdout: string;
  stderr: string;
  exit_code: number | null;
  diagnostics: CompileDiagnostic[];
  /** Why the run did not succeed, ready to show; empty when it did. */
  failure: string;
  /** The compiler that built the program. */
  compiler_version?: string;
}

const DEFAULT_TIME_LIMIT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

export class HewBrowserRunner {
  private readonly client: ProgramCompiler;
  private readonly runInWorker: RunInWorker;
  private readonly createWorker: () => Worker;
  private readonly timeLimitMs: number;
  private readonly maxOutputBytes: number;
  private readonly runtimes = new Map<string, Promise<WebAssembly.Module>>();
  /** A started worker, waiting so that a run needs no further download. */
  private idle: Worker | null = null;

  constructor(options: BrowserRunnerOptions) {
    this.client = options.client;
    this.runInWorker = options.runInWorker;
    this.createWorker = options.createWorker;
    this.timeLimitMs = options.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  /**
   * Download the runtime and start a worker before the first run, so the first
   * run waits only for its compile. A failure here is left for `run` to report.
   */
  async prepare(compilerVersion?: string): Promise<void> {
    this.prepareWorker();
    try {
      await this.runtime(compilerVersion ?? (await this.client.listVersions()).default_version);
    } catch {
      // The run retries the download.
    }
  }

  /** Start a worker before the first run. Enough on its own for `runCompiled`. */
  prepareWorker(): void {
    if (this.idle) return;
    const worker = this.createWorker();
    this.idle = worker;
    // A worker that could not load is replaced, so a later run tries again.
    worker.addEventListener('error', () => {
      if (this.idle === worker) this.idle = null;
    }, { once: true });
  }

  /** Throws when the server cannot be reached or refuses the request. */
  async run(source: string, options: BrowserRunOptions & BrowserBuildOptions = {}): Promise<BrowserRunResult> {
    const { modules: _modules, ...runOptions } = options;
    const { signal } = runOptions;
    if (signal?.aborted) return cancelled();
    this.prepareWorker();
    const { program, diagnostics, failure, compiler_version } = await this.build(source, options);
    const known = { diagnostics, ...(compiler_version === undefined ? {} : { compiler_version }) };
    if (signal?.aborted) return { ...cancelled(), ...known };
    if (!program) {
      return {
        ...known,
        success: false,
        status: 'compile_error',
        stdout: '',
        stderr: '',
        exit_code: null,
        failure,
      };
    }
    return { ...await this.runCompiled(program, runOptions), diagnostics };
  }

  /**
   * Compile a source without running it, to run the program several times with
   * `runCompiled`. Throws when the server cannot be reached or refuses the
   * request.
   */
  async build(source: string, { modules }: BrowserBuildOptions = {}): Promise<BrowserBuild> {
    const {
      success, module, compiler_version: compilerVersion, diagnostics, used_files, error,
    } = await this.client.compile(modules ? { source, files: modules } : source);
    const known = {
      diagnostics,
      used_files,
      ...(compilerVersion === undefined ? {} : { compiler_version: compilerVersion }),
    };
    if (!success || module === undefined || compilerVersion === undefined) {
      const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
      return {
        ...known,
        program: null,
        failure: formatDiagnostics(errors) || error || 'Compilation failed without a diagnostic.',
      };
    }
    const [runtime, program] = await Promise.all([
      this.runtime(compilerVersion),
      WebAssembly.compile(typeof module === 'string' ? decodeBase64(module) : module as BufferSource),
    ]);
    return { ...known, program: { runtime, program, compilerVersion }, failure: '' };
  }

  /** Run a module from `build`, or one compiled ahead of time, without the server. */
  async runCompiled(
    { runtime, program, compilerVersion }: CompiledProgram,
    options: BrowserRunOptions = {},
  ): Promise<BrowserRunResult> {
    const { signal, onOutput, onListen, ...programOptions } = options;
    const base = {
      diagnostics: [],
      ...(compilerVersion === undefined ? {} : { compiler_version: compilerVersion }),
    };
    if (signal?.aborted) return { ...cancelled(), ...base };

    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    const output = { stdout: '', stderr: '' };
    const print = (stream: 'stdout' | 'stderr', text: string) => {
      output[stream] += text;
      if (text) onOutput?.(text, stream);
    };
    const ports = new Set<number>();
    const worker = this.takeWorker();
    const { result, request, cancel } = this.runInWorker(
      worker,
      { ...programOptions, runtime, program, timeLimitMs: this.timeLimitMs, maxOutputBytes: this.maxOutputBytes },
      {
        stdout: (bytes) => print('stdout', decoders.stdout.decode(bytes, { stream: true })),
        stderr: (bytes) => print('stderr', decoders.stderr.decode(bytes, { stream: true })),
        onListen: (port, open) => {
          if (open) ports.add(port);
          else ports.delete(port);
          onListen?.([...ports], request!);
        },
      },
    );
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const { status: hostStatus, exitCode, error } = await result;
      print('stdout', decoders.stdout.decode());
      print('stderr', decoders.stderr.decode());
      const { stdout, stderr } = output;
      const status = runStatus(hostStatus, exitCode, error);
      return {
        ...base,
        success: status === 'ok',
        status,
        stdout,
        stderr,
        exit_code: exitCode,
        failure: this.describe(status, stderr, exitCode, error),
      };
    } finally {
      signal?.removeEventListener('abort', cancel);
      worker.terminate();
      this.prepareWorker();
    }
  }

  private describe(status: BrowserRunStatus, stderr: string, exitCode: number | null, error?: string): string {
    const reported = stderr.trimEnd();
    switch (status) {
      case 'ok':
      case 'compile_error':
        return '';
      case 'time_limit':
        return joinLines(reported, `Stopped after ${this.timeLimitMs / 1000} seconds. Check for an endless loop.`);
      case 'output_limit':
        return joinLines(reported, 'Stopped because the program printed too much.');
      case 'cancelled':
        return joinLines(reported, 'Cancelled.');
      case 'trapped':
        // The runtime reports its own faults, so this is one it could not see,
        // such as the browser's stack running out.
        return joinLines(reported, `The program stopped: ${error ?? 'WebAssembly trap'}.`);
      case 'failed':
        return reported || `Program exited with status ${exitCode}.`;
    }
  }

  private runtime(version: string): Promise<WebAssembly.Module> {
    let runtime = this.runtimes.get(version);
    if (!runtime) {
      runtime = loadRuntime(this.client.runtimeUrl(version)).catch((error) => {
        this.runtimes.delete(version);
        throw error;
      });
      this.runtimes.set(version, runtime);
    }
    return runtime;
  }

  private takeWorker(): Worker {
    const worker = this.idle ?? this.createWorker();
    this.idle = null;
    return worker;
  }
}

function cancelled(): BrowserRunResult {
  return {
    success: false,
    status: 'cancelled',
    stdout: '',
    stderr: '',
    exit_code: null,
    diagnostics: [],
    failure: 'Cancelled.',
  };
}

function runStatus(
  status: 'exited' | 'trapped' | 'budget' | 'cancelled',
  exitCode: number | null,
  error?: string,
): BrowserRunStatus {
  if (status === 'exited') return exitCode === 0 ? 'ok' : 'failed';
  if (status === 'budget') return error?.startsWith('output') ? 'output_limit' : 'time_limit';
  return status;
}

function joinLines(...lines: string[]): string {
  return lines.filter(Boolean).join('\n');
}

async function loadRuntime(url: string): Promise<WebAssembly.Module> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The Hew runtime could not be downloaded (HTTP ${response.status}).`);
  return WebAssembly.compileStreaming(response);
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Whether the program only failed to build because it uses something a browser
 * does not have, such as sockets. `client.run()` can run it on the server.
 */
export function isNativeOnly({ status, diagnostics }: Pick<BrowserRunResult, 'status' | 'diagnostics'>): boolean {
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
  return status === 'compile_error'
    && errors.length > 0
    && errors.every(({ code, channel }) => code === 'E_TARGET_UNSUPPORTED' || channel === 'limitation');
}

/** Plain text for an output panel; the caller escapes it for HTML. */
export function formatDiagnostics(diagnostics: CompileDiagnostic[]): string {
  return diagnostics.map((diagnostic) => [
    location(diagnostic) + diagnostic.message,
    // A note names a file only when it differs from its diagnostic's.
    ...diagnostic.notes.map((note) => `Note: ${location({ file: diagnostic.file, ...note })}${note.message}`),
    ...diagnostic.help.map((help) => `Help: ${help}`),
  ].join('\n')).join('\n\n');
}

function location({ file, span }: { file: string; span?: CompileDiagnosticSpan }): string {
  // Line zero marks a diagnostic with no place in the source.
  const position = span && span.start_line > 0 ? `line ${span.start_line}, column ${span.start_col}` : '';
  // The server compiles the submitted source under this name.
  if (file !== 'program.hew') return position ? `${file}, ${position}: ` : `${file}: `;
  return position ? `L${position.slice(1)}: ` : '';
}
