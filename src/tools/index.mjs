import { resolve, sep } from 'node:path';
import { createFsTools } from './fs-tools.mjs';
import { createSearchTools } from './search-tools.mjs';
import { createBashTool } from './bash-tool.mjs';
import { normalizeToolName } from '../permissions.mjs';

export function resolveWorkspacePath(cwd, targetPath, { allowOutside = false } = {}) {
  const root = resolve(cwd);
  const resolved = resolve(root, targetPath ?? '.');
  if (!allowOutside) {
    const inside =
      resolved === root ||
      (process.platform === 'win32'
        ? resolved.toLowerCase().startsWith(root.toLowerCase() + sep)
        : resolved.startsWith(root + sep));
    if (!inside) {
      throw new Error(
        `Path escapes workspace root: ${targetPath} (resolved to ${resolved})`
      );
    }
  }
  return resolved;
}

export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read a file with 1-based line numbers. Returns numbered lines; detects binary files; truncates large output.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path (relative to workspace root or absolute inside it).' },
          start_line: { type: 'integer', description: 'First line to read (1-based, inclusive).' },
          end_line: { type: 'integer', description: 'Last line to read (1-based, inclusive).' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write a file, creating parent directories. Returns a unified diff summary.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        'Replace exact text in a file. Fails if old_string is missing, empty, equal to new_string, or ambiguously matched (unless replace_all).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean', default: false },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List a directory tree, deterministic sort. Skips .git and node_modules.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', default: '.' },
          max_depth: { type: 'integer', default: 2 },
          include_hidden: { type: 'boolean', default: false },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      description: 'Find files by glob pattern (supports **, *, ?, {a,b}).',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string', default: '.' },
          limit: { type: 'integer', default: 200 },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description: 'Recursive regex search over text files.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression.' },
          path: { type: 'string', default: '.' },
          glob: { type: 'string', description: 'Optional filename glob filter.' },
          case_insensitive: { type: 'boolean', default: false },
          max_results: { type: 'integer', default: 100 },
          context_lines: { type: 'integer', default: 0 },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Run a shell command inside the workspace. Output is truncated at 16KB.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout_ms: { type: 'integer', description: 'Timeout in ms (default 30000, clamped 100-300000).' },
          cwd: { type: 'string', description: 'Working directory inside the workspace.' },
        },
        required: ['command'],
      },
    },
  },
];

export function createToolExecutor({
  cwd,
  allowOutsideWorkspace = false,
  bashTimeoutMs = 30000,
  onCheckpoint,
  extraTools = null, // { definitions: [], handlers: {} } — power/mcp/custom tools
}) {
  const fsTools = createFsTools({ cwd, allowOutsideWorkspace, onCheckpoint });
  const searchTools = createSearchTools({ cwd, allowOutsideWorkspace });
  const bashTool = createBashTool({ cwd, allowOutsideWorkspace, bashTimeoutMs });

  const handlers = {
    ...fsTools,
    ...searchTools,
    ...bashTool,
    ...(extraTools?.handlers || {}),
  };
  const definitions = [...TOOL_DEFINITIONS, ...(extraTools?.definitions || [])];

  async function execute(name, args = {}, context = {}) {
    const tool = normalizeToolName(name);
    const handler = handlers[tool] || handlers[name];
    if (!handler) {
      return { ok: false, error: `Unknown tool: ${name}` };
    }
    try {
      const result = await handler(args, context);
      return { ok: true, output: result };
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  return {
    execute,
    tools: definitions,
    hasTool: (name) => !!(handlers[normalizeToolName(name)] || handlers[name]),
  };
}
