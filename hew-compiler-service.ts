/**
 * The worker side of `BrowserCompiler`: compiles programs away from the page's
 * own thread, so typing stays smooth.
 *
 * `./compiler-worker` is a ready worker for a bundler. A page without one
 * writes its own module worker, because a worker does not use the page's
 * import map:
 *
 *     import init, { Compiler } from './hew_browser_compiler.js';
 *     import { serveCompiler } from './hew-compiler-service.js';
 *     serveCompiler({ init, Compiler });
 */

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

/** The parts of `@hew-lang/browser-compiler` that the worker uses. */
export interface CompilerPackage {
  init: (options: { module_or_path: WebAssembly.Module }) => Promise<unknown>;
  Compiler: new (runtime: Uint8Array) => {
    warm_up(): void;
    compile_project(entry: string, paths: string[], contents: string[]): CompilerResult;
  };
}

export type CompilerMessage =
  | { module: WebAssembly.Module; runtimeUrl: string }
  | { entry: string; paths: string[]; contents: string[] };

export type CompilerReply = { ready: true } | CompilerResult | { failure: string };

/** Answers the messages of a `BrowserCompiler` on this worker. */
export function serveCompiler({ init, Compiler }: CompilerPackage): void {
  let compiler: InstanceType<typeof Compiler>;

  async function start(module: WebAssembly.Module, runtimeUrl: string): Promise<void> {
    const [response] = await Promise.all([fetch(runtimeUrl), init({ module_or_path: module })]);
    if (!response.ok) throw new Error(`The Hew runtime could not be downloaded (HTTP ${response.status}).`);
    compiler = new Compiler(new Uint8Array(await response.arrayBuffer()));
    compiler.warm_up();
  }

  globalThis.onmessage = async ({ data }: MessageEvent<CompilerMessage>) => {
    let reply: CompilerReply;
    try {
      if ('module' in data) {
        await start(data.module, data.runtimeUrl);
        reply = { ready: true };
      } else {
        reply = compiler.compile_project(data.entry, data.paths, data.contents);
      }
    } catch (error) {
      reply = { failure: error instanceof Error ? error.message : String(error) };
    }
    globalThis.postMessage(reply);
  };
}
