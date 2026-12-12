// src/tools.js — the only way the agent can touch the world.
//
// Two jobs, both load-bearing for the demo:
//   1. every execution is a `gen_ai.execute_tool` span with the real result;
//   2. every malformed call is recorded as a *broken tool call* with a reason,
//      because "my 4B model emits bad JSON sometimes" is data, not noise.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { withSpan, setAttrs } from './trace.js';

const within = (root, p) => {
  const r = resolve(root, p);
  const rel = relative(root, r);
  return rel.startsWith('..') || rel.includes(':') ? null : r;
};

export const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files under the repository root.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Relative dir, default "."' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the repository.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Overwrite a UTF-8 text file inside the repository.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_tests',
      description: 'Run the repository test suite. Returns exit code, stdout, stderr.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

/** Structural validation, deliberately strict — this is where bad args surface. */
function validateArgs(def, args) {
  const problems = [];
  const schema = def.function.parameters ?? {};
  const props = schema.properties ?? {};
  for (const key of schema.required ?? []) {
    if (args[key] === undefined) problems.push(`missing required "${key}"`);
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key];
    if (!spec) {
      problems.push(`unexpected property "${key}"`);
      continue;
    }
    const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    if (spec.type && actual !== spec.type) problems.push(`"${key}": expected ${spec.type}, got ${actual}`);
  }
  return problems;
}

export function makeTools({ root, brokenCalls }) {
  const defs = new Map(TOOL_DEFS.map((d) => [d.function.name, d]));

  return async function executeTool({ name, rawArguments, agentName }) {
    return withSpan(
      {
        op: 'gen_ai.execute_tool',
        name: `execute_tool ${name}`,
        attributes: {
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.agent.name': agentName,
          'gen_ai.tool.name': name,
          'gen_ai.tool.description': defs.get(name)?.function.description,
          'gen_ai.tool.call.arguments': String(rawArguments ?? ''),
        },
      },
      async (span) => {
        const fail = (reason, detail) => {
          const record = { tool: name, agent: agentName, reason, detail: String(detail ?? '').slice(0, 300) };
          brokenCalls.push(record);
          setAttrs(span, {
            'warden.broken_tool_call': true,
            'warden.broken_reason': reason,
            'error.type': 'BrokenToolCall',
          });
          span.status = 'error';
          return { ok: false, error: `${reason}: ${record.detail}` };
        };

        const def = defs.get(name);
        if (!def) return fail('unknown_tool', name);

        let args;
        try {
          args = rawArguments.trim() === '' ? {} : JSON.parse(rawArguments);
        } catch (err) {
          return fail('invalid_json_arguments', err.message);
        }
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
          return fail('arguments_not_an_object', JSON.stringify(args).slice(0, 120));
        }
        const problems = validateArgs(def, args);
        if (problems.length) return fail('schema_mismatch', problems.join('; '));

        try {
          let result;
          switch (name) {
            case 'list_files': {
              const dir = args.path ?? '.';
              const abs = within(root, dir);
              if (!abs) return fail('path_escape', dir);
              result = walk(abs, root);
              break;
            }
            case 'read_file': {
              const abs = within(root, args.path);
              if (!abs) return fail('path_escape', args.path);
              result = { path: args.path, content: readFileSync(abs, 'utf8') };
              break;
            }
            case 'write_file': {
              const abs = within(root, args.path);
              if (!abs) return fail('path_escape', args.path);
              mkdirSync(dirname(abs), { recursive: true });
              writeFileSync(abs, args.content, 'utf8');
              result = { path: args.path, bytes: Buffer.byteLength(args.content) };
              break;
            }
            case 'run_tests': {
              const started = Date.now();
              try {
                const stdout = execFileSync(process.execPath, ['--test'], {
                  cwd: root,
                  encoding: 'utf8',
                  timeout: 60_000,
                  env: { ...process.env, NODE_OPTIONS: '' },
                });
                result = { exitCode: 0, stdout: stdout.slice(-4000), durationMs: Date.now() - started };
              } catch (err) {
                result = {
                  exitCode: err.status ?? 1,
                  stdout: String(err.stdout ?? '').slice(-4000),
                  stderr: String(err.stderr ?? '').slice(-2000),
                  durationMs: Date.now() - started,
                };
              }
              setAttrs(span, { 'warden.tests.exit_code': result.exitCode });
              break;
            }
            default:
              return fail('unimplemented_tool', name);
          }
          setAttrs(span, { 'gen_ai.tool.call.result': JSON.stringify(result).slice(0, 6000) });
          return { ok: true, result };
        } catch (err) {
          setAttrs(span, { 'error.type': err.constructor.name });
          span.status = 'error';
          return { ok: false, error: `${err.constructor.name}: ${err.message}`.slice(0, 300) };
        }
      },
    );
  };
}

function walk(dir, root) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    const abs = join(dir, entry);
    const rel = relative(root, abs).split('\\').join('/');
    const st = statSync(abs);
    if (st.isDirectory()) out.push(...walk(abs, root).files);
    else out.push({ path: rel, bytes: st.size });
  }
  return { files: out };
}
