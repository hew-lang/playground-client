/**
 * Compiles Hew in the page with `@hew-lang/browser-compiler`.
 *
 * It answers the calls that `HewBrowserRunner` makes on a playground client,
 * so a page that passes one to the runner sends no program to a server.
 */

import type {
  CompileDiagnostic,
  CompileDiagnosticSpan,
  CompileRequest,
  CompileResponse,
  VersionsResponse,
} from './hew-playground-client.js';
import type { CompilerDiagnostic, CompilerMessage, CompilerReply, CompilerResult } from './hew-compiler-service.js';

export interface BrowserCompilerOptions {
  /** The compiled `compiler.wasm` of `@hew-lang/browser-compiler`. An editor on
   *  the page can start from the same module. */
  module: () => Promise<WebAssembly.Module>;
  /** Where the page serves `hew_runtime.wasm` of the same package. */
  runtimeUrl: string;
  /** The version of the package. */
  compilerVersion: string;
  /** Starts a worker from `@hew-lang/playground-client/compiler-worker`. */
  createWorker: () => Worker;
  /** Gives up on a compile after this long. Defaults to 10 seconds. */
  timeLimitMs?: number;
}

/** The compiler could not start, or stopped on its own; the program may be fine. */
export class CompilerUnavailableError extends Error {
  override name = 'CompilerUnavailableError';
}

/** The server compiles the submitted source under this name. */
const ENTRY = 'program.hew';
const DEFAULT_TIME_LIMIT_MS = 10_000;

export class BrowserCompiler {
  private readonly options: BrowserCompilerOptions;
  private worker: Promise<Worker> | null = null;
  /** Settles when the compiles asked for so far are done; a worker takes one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: BrowserCompilerOptions) {
    this.options = options;
  }

  /** Start the compiler before the first run, so the run does not wait for it.
   *  A failure is tried again by the next call or compile. */
  async prepare(): Promise<void> {
    await this.start();
  }

  /** Give back the compiler's memory once the compiles asked for are done, for
   *  instance when an app goes to the background. The next compile starts it
   *  again. */
  stop(): Promise<void> {
    const stopped = this.queue.then(async () => {
      const worker = this.worker;
      this.worker = null;
      (await worker?.catch(() => null))?.terminate();
    });
    this.queue = stopped;
    return stopped;
  }

  /** Throws `CompilerUnavailableError` when the compiler itself fails. */
  compile(request: CompileRequest | string): Promise<CompileResponse> {
    const answer = this.queue.then(() => this.build(request));
    this.queue = answer.catch(() => {});
    return answer;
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

  private async build(request: CompileRequest | string): Promise<CompileResponse> {
    const { source, files = [] } = typeof request === 'string' ? { source: request } : request;
    const sources = new Map([[ENTRY, source], ...files.map(({ path, source: text }) => [path, text] as const)]);
    const worker = await this.start();
    const started = performance.now();
    let result: CompilerResult;
    try {
      result = await ask(
        worker,
        { entry: ENTRY, paths: [...sources.keys()], contents: [...sources.values()] },
        this.options.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS,
      ) as CompilerResult;
    } catch (error) {
      // A compiler that stopped cannot be used again; the next compile starts another.
      this.worker = null;
      throw new CompilerUnavailableError(`The Hew compiler stopped in this browser. ${describe(error)}`);
    }
    return {
      success: result.bytes !== undefined,
      ...(result.bytes ? { module: encodeBase64(result.bytes) } : {}),
      diagnostics: result.diagnostics.map((diagnostic) => located(diagnostic, sources)),
      used_files: result.used_files,
      compiler_version: this.options.compilerVersion,
      elapsed_ms: Math.round(performance.now() - started),
      cached: false,
    };
  }

  private start(): Promise<Worker> {
    if (!this.worker) {
      const starting = this.launch();
      this.worker = starting;
      starting.catch(() => {
        if (this.worker === starting) this.worker = null;
      });
    }
    return this.worker;
  }

  private async launch(): Promise<Worker> {
    try {
      const module = await this.options.module();
      const worker = this.options.createWorker();
      // A worker script may have another base address than the page.
      await ask(worker, { module, runtimeUrl: new URL(this.options.runtimeUrl, globalThis.location?.href).href });
      return worker;
    } catch (error) {
      throw new CompilerUnavailableError(`The Hew compiler could not start in this browser. ${describe(error)}`);
    }
  }
}

/** Sends one message and waits for its reply. The worker ends when that fails. */
async function ask(worker: Worker, message: CompilerMessage, limitMs?: number): Promise<CompilerReply> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      if (limitMs !== undefined) {
        timer = setTimeout(() => reject(new Error(`Compiling took longer than ${limitMs / 1000} seconds.`)), limitMs);
      }
      worker.onmessage = ({ data }: MessageEvent<CompilerReply>) => {
        if ('failure' in data) reject(new Error(data.failure));
        else resolve(data);
      };
      worker.onerror = (event) => reject(new Error(event.message || 'Its worker could not load.'));
      worker.postMessage(message);
    });
  } catch (error) {
    worker.terminate();
    throw error;
  } finally {
    clearTimeout(timer);
  }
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

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
