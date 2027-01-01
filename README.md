# @hew-lang/playground-client

Lightweight TypeScript client for the Hew Playground API.

## Install

Install the compiled archive from the versioned public release:

```bash
npm install https://github.com/hew-lang/playground-client/releases/download/v0.5.0/hew-lang-playground-client-0.5.0.tgz
```

The archive includes JavaScript and TypeScript declarations. It needs no GitHub
package token. The release also includes `SHA256SUMS`; consumers should commit
their package-manager lockfile to pin the archive's integrity.

## Simplest usage

```ts
import { HewPlaygroundClient } from '@hew-lang/playground-client';

const client = new HewPlaygroundClient('https://livecode-v1.hew.sh');

const result = await client.run(`
import std.io.scanner.{words};

enum Greeting {
  Message(string);
}

fn main() {
  let tokens = words("hello world");
  let greeting: Greeting = .Message("hello");
  match greeting {
    .Message(text) => println(f"{text} ({tokens.len()})"),
  }
}
`);
console.log(result.stdout);
```

Hew 0.11 uses dotted module paths and grouped selections such as
`std.io.scanner.{words}`, interpolated strings `f"{expr}"`, and contextual enum
constructors and patterns such as `.Message`. Retired `::` paths and Rust-style
turbofish syntax produce migration diagnostics such as
`E_PATH_LEGACY_SEPARATOR` and `E_LEGACY_TURBOFISH` on relevant compiler
releases.

This client neither embeds a compiler nor interprets compiler diagnostics: it
transports source and preserves opaque compiler stderr from the server. Its
default follows the server's current compiler; diagnostic text, codes, and
supported syntax remain compiler-version-dependent. Use `listVersions()` to see
which versions the server currently provides.

## Execution targets

The hosted API runs native programs (`execution_mode: "native"`). It refuses
`execution_mode: "wasm"` with HTTP 422 and never silently runs the request
natively. Admitted `RunResponse` payloads (HTTP 200) always report
`execution_mode: "native"`; `execution_mode` is absent when validation or
control-plane admission rejected the request.

To run a program in the page instead, see [Run in the browser](#run-in-the-browser).
Await `run()` and display compiler-authored errors, notes and suggestions
without translating them into a different set of diagnostic rules.

## Runtime requirements

- Works in modern browsers.
- Works in Node.js when `fetch` is available globally.
- For older runtimes or custom transport, pass your own `fetch` implementation in the client options.

## Run in the browser

`@hew-lang/playground-client/browser` compiles on the server and runs the
result in the page, on a worker. The program never runs on the server. It needs
a server with compiler 0.15.0 or later, and `@hew-lang/wasm-host`:

```ts
import { runInWorker } from '@hew-lang/wasm-host';
import HostWorker from '@hew-lang/wasm-host/worker?worker'; // Vite
import { HewPlaygroundClient } from '@hew-lang/playground-client';
import { HewBrowserRunner } from '@hew-lang/playground-client/browser';

const runner = new HewBrowserRunner({
  client: new HewPlaygroundClient('https://livecode-v1.hew.sh'),
  runInWorker,
  createWorker: () => new HostWorker(),
});

void runner.prepare(); // optional: download the runtime before the first run
const result = await runner.run('fn main() { println("hi"); }');
console.log(result.success ? result.stdout : result.failure);
```

- The first run downloads the Hew runtime, about 1.3 MB. The browser keeps it
  until the server moves to another compiler version.
- `status` says how a run ended: `ok`, `compile_error`, `failed` (a panic or a
  nonzero exit status), `trapped`, `time_limit`, `output_limit` or `cancelled`.
  `failure` explains anything but `ok` in plain text.
- A run repeats exactly: its clock is virtual and its randomness is seeded.
  Pass `seed` to change it, or `live: true` for the real clock and fresh
  randomness. `stdin` and `files` supply input, and `signal` stops a run.
- `modules` are files the source can import: `{ path: 'user/nav.hew', source }`
  is `user.nav`.
- `build(source, { modules })` compiles without running. Pass its `program` to
  `runCompiled` as often as needed, for instance with different `stdin`; its
  `used_files` names the modules the program uses.
- `runCompiled({ runtime, program })` also runs a module that was compiled ahead of
  time, with the runtime it was built for, and never contacts the server.
- `run()` throws when the server cannot be reached or refuses the request.

`isNativeOnly(result)` tells a program that uses something browsers lack, such
as sockets, from one with a mistake.

Without the runner, `client.compile(source)` returns the module and
`client.runtimeUrl(version)` the address of the runtime it needs.

### Compile in the page

With `@hew-lang/browser-compiler` and `@hew-lang/wasm-host` 0.16.0 or later the
page compiles too, and sends no program to a server. One background worker
compiles, runs tests and answers the editor. Write that worker, `compiler.worker.ts`:

```ts
import init, * as compiler from '@hew-lang/browser-compiler';
import compilerUrl from '@hew-lang/browser-compiler/compiler.wasm?url'; // Vite
import { runInWorker } from '@hew-lang/wasm-host';
import HostWorker from '@hew-lang/wasm-host/worker?worker';
import { serveCompiler } from '@hew-lang/playground-client/compiler-service';

serveCompiler({
  compiler,
  init: () => init({ module_or_path: compilerUrl }),
  runInWorker,
  createWorker: () => new HostWorker(),
});
```

Then pass a `BrowserCompiler` to the runner in place of the client:

```ts
import runtimeUrl from '@hew-lang/browser-compiler/hew_runtime.wasm?url';
import { BrowserCompiler } from '@hew-lang/playground-client/compiler';
import CompilerWorker from './compiler.worker?worker';

const compiler = new BrowserCompiler({
  createWorker: () => new CompilerWorker(),
  runtimeUrl,
  compilerVersion: '0.16.0',
});
const runner = new HewBrowserRunner({ client: compiler, runInWorker, createWorker });
void runner.prepare(); // also starts the compiler

const { tests, failure } = await compiler.test({ source });
const hover = await compiler.editor('hover', source, byteOffset);
```

- The download is about 5 MB.
- `test()` takes `test` and `seed` to repeat one test, and its `onTest` and
  `signal` options follow and stop the run. `describeTest` explains a result.
- `editor()` calls an editor function of the compiler package and parses its
  JSON. Positions are UTF-8 byte offsets.
- All of them throw `CompilerUnavailableError` when the compiler cannot start or
  stops on its own. The next call starts it again.
- For a program that a browser cannot build, such as one that opens sockets,
  `isNativeOnly(result)` is true.
- `compiler.stop()` gives back the compiler's memory, for instance when a phone
  app goes to the background. The next call starts it again.
- Set `worker: { format: 'es' }` in a Vite configuration.
- Without a bundler, use relative imports in the worker, because a worker does
  not use the page's import map.

### Use a program while it runs

`onOutput` receives the output as the program prints it. A program that serves
HTTP calls `onListen` with its ports and a function that sends it a request:

```ts
const controller = new AbortController();
await runner.run(source, {
  signal: controller.signal,
  onOutput: (text) => show(text),
  onListen: async ([port], send) => {
    if (port === undefined) return;
    const { status, body } = await send({ port, method: 'GET', target: '/' });
    console.log(status, new TextDecoder().decode(body));
  },
});
```

The request goes to the program itself and nothing leaves the page. Time that a
program spends waiting for requests does not count towards its limit, so it runs
until `controller.abort()`. Serving HTTP needs Chrome or Edge 137, Firefox 153 or
Safari 27; `supportsHttp` of `@hew-lang/wasm-host` tells.

### Develop against a local compiler

`npx hew-playground-dev-server --hew /path/to/hew` serves the compile, runtime,
test and version endpoints on `http://localhost:3030` from an installed Hew
0.15.0 or later. It runs tests without a sandbox, so it accepts only pages
served from your own machine.

## Client construction

```ts
import { HewPlaygroundClient } from '@hew-lang/playground-client';

const client = new HewPlaygroundClient({
  baseUrl: 'https://livecode-v1.hew.sh',
  headers: {
    Authorization: 'Bearer <token>',
  },
});
```

## Compiler version selection

By default, `run()` and `test()` omit `compiler_version` so the server chooses
its current default. Pin a version client-wide or per request when reproducible
version selection is required. Passing `null` also selects the server default:

```ts
const versions = await client.listVersions();
console.log(versions.default_version, versions.available_versions);

// Pin a version client-wide
const pinned = new HewPlaygroundClient({
  baseUrl: 'https://livecode-v1.hew.sh',
  compilerVersion: versions.default_version,
});

// Let the server decide (tracks the server's default as it advances)
const tracking = new HewPlaygroundClient({
  baseUrl: 'https://livecode-v1.hew.sh',
  compilerVersion: null,
});

// Per-request override (explicit null selects the server default)
await pinned.run({ source: 'fn main() {}', compiler_version: '0.10.0' });
await pinned.run({ source: 'fn main() {}', compiler_version: null });
```

Examples returned by `listExamples()` carry a `capabilities` object
describing their execution tier (`browser` is always `'analysis-only'`;
`wasi` is `'runnable'` or `'unsupported'`):

```ts
const examples = await client.listExamples();
const runnableInWasi = examples.filter((example) => example.capabilities.wasi === 'runnable');
```

## Running tests

`test()` calls `POST /api/test` (requiring compiler `>= 0.7.0`) and parses the
server's `application/x-ndjson` event stream into a `TestResponse`.
`test_discovered` events emit `identity` values formatted as `<file>::<name>`;
pass only the bare identifier (`entry.identity.split('::').pop()`) in
`TestRequest.test`. A source file without `#[test]` functions exits non-zero and
resolves with `{ success: false, error: "No test functions found.\n" }`:

```ts
const discovered = await client.test({
  source: `
#[test]
fn adds() {
  assert(2 + 2 == 4);
}
`,
  list_only: true,
});
const bareName = discovered.discovered[0]?.identity.split('::').pop();

const report = await client.test({
  source: `
#[test]
fn adds() {
  assert(2 + 2 == 4);
}
`,
  test: bareName ?? 'adds',
});
console.log(report.success, report.passed, report.failed);
```

Every deterministic test runs under a seed, which its `report.seed` records.
Pass that string back as `seed` to repeat the run.

`describeTest(result)` turns one finished test into a message and output ready
to show. `compile_error` carries the compiler's report when the source did not
compile.

### Constructor options

| Option | Type | Description |
| --- | --- | --- |
| `baseUrl` | `string` | Base URL of the playground server. |
| `fetch` | `PlaygroundFetch` | Optional custom fetch implementation. |
| `headers` | `PlaygroundHeadersInit` | Optional default headers added to every request. |
| `compilerVersion` | `string \| null` | Optional `compiler_version` sent on every `run()`, `compile()` and `test()`. Omit it or pass `null` to use the server default. |

## API overview

The client mirrors the HTTP API with typed methods:

| Method | Description |
| --- | --- |
| `health()` | Checks worker readiness (`GET /api/health`). |
| `run(sourceOrRequest)` | Compiles and runs Hew source code. Pass a string for defaults, or a `RunRequest` object to set `compiler_version` and `execution_mode`. |
| `compile(sourceOrRequest)` | Builds a program for the browser without running it (`POST /api/compile`). |
| `runtimeUrl(version)` | The address of the runtime a compiled module needs. |
| `test(sourceOrRequest)` | Discovers or runs Hew `#[test]` functions (`POST /api/test`) and parses the NDJSON event stream into a `TestResponse`. |
| `listVersions()` | Lists available compiler versions and the server default. |
| `listExamples()` | Lists built-in example programs plus capability metadata. |
| `createShare(sourceOrRequest)` | Stores source code and returns a share ID. |
| `getShare(id)` | Fetches a previously shared snippet. |

The package exports these request/response types:

- `ExecutionMode`, `RunRequest`, `RunResponse`
- `CompileRequest`, `CompileResponse`, `CompileDiagnostic`, `CompileDiagnosticSpan`, `ModuleFile`
- `TestRequest`, `TestResponse`, `TestEvent`, `TestOutcome`, `TestReport`, `TestReportSite`, `TestReportAssertion`
- `TestDiscoveredEvent`, `TestRunStartedEvent`, `TestFileCompiledEvent`, `TestStartedEvent`, `TestFinishedEvent`, `TestRunFinishedEvent`, `TestErrorEvent`
- `Example`, `ExampleCapabilities`, `BrowserExampleCapability`, `WasiExampleCapability`
- `ShareRequest`, `ShareResponse`, `ShareGetResponse`
- `VersionsResponse`
- `ErrorResponse`
- `PlaygroundClientOptions`, `PlaygroundFetch`, `PlaygroundRequestInit`, `PlaygroundResponseLike`, `PlaygroundResponseHeaders`, `PlaygroundHeadersInit`, `PlaygroundHeadersLike`
- `PlaygroundApiError`

It also exports the `createHewPlaygroundClient()` factory and the
`isPlaygroundApiError()` type guard.

## Error handling

Non-2xx HTTP responses throw `PlaygroundApiError`.

```ts
import { HewPlaygroundClient, PlaygroundApiError } from '@hew-lang/playground-client';

const client = new HewPlaygroundClient('https://livecode-v1.hew.sh');

try {
  const share = await client.createShare('fn main() { println(1); }');
  console.log(share.id);
} catch (error) {
  if (error instanceof PlaygroundApiError) {
    console.error(error.status, error.body);
  }
}
```

`run()` and `test()` report compile failures and test failures inside their
returned `RunResponse` (`success`, `compile_error`, `exit_code`) or `TestResponse`
(`success`, `failed`, `error`, `tests`) rather than throwing on HTTP 200.

The share API stores source only. A UI that pins a shared snippet must retain
the compiler version in its URL and pass that value to `run()` when executing
the snippet.

## Related artifacts

- `openapi.json` — machine-readable HTTP API specification.
- `hew-playground-client.ts` — canonical single-file SDK source if you want to vendor the client directly.
- `hew-browser-runner.ts` — source of the browser runner.

For a local checkout of this repository, you can swap the import path to `./hew-playground-client`.

## Releasing

1. Bump `version` in `package.json` and update the README/API docs.
2. Run `npm run test:sdk` locally.
3. Commit and push to `main`.
4. After publication approval, tag the release. The **Release** workflow checks
   the exact tag/version, installs and tests without registry credentials, then
   publishes the compiled archive and `SHA256SUMS` with the release notes.

An approved older tag can be packaged with the workflow's `release_tag` input.
Reruns compare existing assets and refuse to replace different bytes. The
separate **Publish** workflow remains available for optional registry mirrors;
its ownership and permissions are unchanged.

## License

MIT License. Copyright (c) 2026 Stephen Olesen.
