#!/usr/bin/env node
/**
 * A local stand-in for the playground server, for developing and testing a
 * page against an installed Hew compiler:
 *
 *   npx hew-playground-dev-server --hew ~/.hew/bin/hew --port 3030
 *
 * It answers /api/versions, /api/compile, /api/runtime/{version} and
 * /api/test. Tests run unsandboxed, so it listens on the loopback interface
 * and refuses requests from pages that are not served from this machine.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs, promisify } from 'node:util';

const exec = promisify(execFile);
const MAX_BODY = 512 * 1024;

const { values: flags } = parseArgs({
  options: {
    hew: { type: 'string', default: process.env.HEW ?? 'hew' },
    port: { type: 'string', default: '3030' },
  },
});

async function findCompiler(name) {
  const path = name.includes('/') ? name : (await exec('which', [name])).stdout.trim();
  const { stdout } = await exec(path, ['--version']);
  const version = stdout.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0];
  if (!version) throw new Error(`cannot read a version from ${JSON.stringify(stdout)}`);
  const runtime = join(dirname(dirname(await realpath(path))), 'lib/wasm32-wasip1/hew_runtime.wasm');
  return { path, version, runtime: await readFile(runtime) };
}

/** Run hew on the submitted source; resolves whatever its exit status is. */
async function runHew(compiler, { source, files = [] }, args, collect = async () => undefined) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'hew-playground-')));
  try {
    await writeFile(join(cwd, 'program.hew'), source);
    for (const { path, source: module } of files) {
      if (path.includes('/')) {
        // Each directory is a package, so its modules can import each other.
        const [name] = path.split('/');
        await mkdir(join(cwd, dirname(path)), { recursive: true });
        await writeFile(join(cwd, name, 'hew.toml'), `[package]\nname = "${name}"\n`);
      }
      await writeFile(join(cwd, path), module);
    }
    const result = await exec(compiler.path, args, { cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })
      .then(({ stdout, stderr }) => ({ ok: true, stdout, stderr }))
      .catch((error) => ({ ok: false, stdout: error.stdout ?? '', stderr: error.stderr || String(error) }));
    // The compiler names imported modules by absolute path.
    result.stdout = result.stdout.replaceAll(`${cwd}/`, '');
    return { ...result, collected: result.ok ? await collect(cwd) : undefined };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function compile(compiler, { source, files = [] }) {
  const started = performance.now();
  const { ok, stdout, stderr, collected } = await runHew(
    compiler,
    { source, files },
    ['build', 'program.hew', '-o', 'program.wasm', '--target', 'wasm32-wasi', '--link=dynamic', '--format', 'json', '--error-limit', '20', '--emit-deps', 'program.d'],
    async (cwd) => ({
      module: await readFile(join(cwd, 'program.wasm'), 'base64'),
      dependencies: (await readFile(join(cwd, 'program.d'), 'utf8')).replaceAll(`${cwd}/`, '').split(/\s+/),
    }),
  );
  let diagnostics = [];
  try {
    diagnostics = JSON.parse(stdout);
  } catch {
    // stderr explains a compiler that wrote no JSON.
  }
  const explained = diagnostics.some(({ severity }) => severity === 'error');
  return {
    success: ok,
    ...(ok ? { module: collected.module } : {}),
    diagnostics,
    used_files: files.map(({ path }) => path).filter((path) => collected?.dependencies.includes(path)),
    ...(ok || explained ? {} : { error: stderr }),
    compiler_version: compiler.version,
    elapsed_ms: Math.round(performance.now() - started),
    cached: false,
  };
}

async function test(compiler, { source, test: name, list_only: listOnly, seed }) {
  const args = ['test', name ? `program.hew::${name}` : 'program.hew', '--format', 'json', '--color', 'never', '--jobs', '1'];
  if (listOnly) args.push('--list');
  if (seed !== undefined) args.push('--seed', seed);
  const { ok, stdout, stderr } = await runHew(compiler, { source }, args);
  const finished = ok || stdout.includes('"event":"run_finished"');
  return stdout + (finished ? '' : `${JSON.stringify({ event: 'error', message: stderr })}\n`);
}

async function readJson(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new Error('Expected a JSON body');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Request too large');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (typeof body?.source !== 'string') throw new Error('Expected a source');
  for (const file of body.files ?? []) {
    if (!/^([A-Za-z_]\w*\/)*[A-Za-z_]\w*\.hew$/.test(file?.path) || file.path === 'program.hew' || typeof file.source !== 'string') {
      throw new Error(`Invalid module path ${JSON.stringify(file?.path)}`);
    }
  }
  if (body.test !== undefined && !/^\w+$/.test(body.test)) throw new Error('Invalid test selection');
  if (body.seed !== undefined && !/^\d{1,20}$/.test(body.seed)) throw new Error('Invalid test seed');
  return body;
}

function isLocalOrigin(origin) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname);
}

function serve(compiler) {
  return createServer(async (request, response) => {
    const reply = (status, type, body, headers = {}) => {
      response.writeHead(status, { 'content-type': type, ...headers }).end(body);
    };
    const { origin } = request.headers;
    try {
      if (origin !== undefined) {
        if (!isLocalOrigin(origin)) return reply(403, 'text/plain', 'Only local pages may use this server');
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('access-control-allow-headers', 'content-type, x-hew-version');
        response.setHeader('vary', 'origin');
      }
      if (request.method === 'OPTIONS') return reply(204, 'text/plain');
      const route = `${request.method} ${new URL(request.url, 'http://localhost').pathname}`;
      if (route === 'GET /api/versions') {
        return reply(200, 'application/json', JSON.stringify({
          default_version: compiler.version, available_versions: [compiler.version],
        }));
      }
      if (route === `GET /api/runtime/${compiler.version}`) {
        // A compiler under development can change without a new version.
        return reply(200, 'application/wasm', compiler.runtime, { 'cache-control': 'no-cache' });
      }
      if (route === 'POST /api/compile') {
        return reply(200, 'application/json', JSON.stringify(await compile(compiler, await readJson(request))));
      }
      if (route === 'POST /api/test') {
        return reply(200, 'application/x-ndjson', await test(compiler, await readJson(request)));
      }
      reply(404, 'application/json', JSON.stringify({ error: 'Not found' }));
    } catch (error) {
      reply(400, 'application/json', JSON.stringify({ error: error.message }));
    }
  });
}

try {
  const compiler = await findCompiler(flags.hew);
  const server = serve(compiler).listen(Number(flags.port), '127.0.0.1', () => {
    console.log(`Hew ${compiler.version} on http://localhost:${server.address().port}`);
  });
} catch (error) {
  console.error(`hew-playground-dev-server needs Hew 0.15.0 or later: ${error.message}`);
  process.exitCode = 1;
}
