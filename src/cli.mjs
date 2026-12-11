import { createInterface } from 'node:readline';
import { join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync, statSync } from 'node:fs';
import { loadRuntimeConfig, DEFAULTS } from './config.mjs';
import {
  createPermissionChecker,
  PERMISSION_MODES,
} from './permissions.mjs';
import { createToolExecutor } from './tools/index.mjs';
import { createPowerTools } from './power-tools.mjs';
import { createSpawnTools } from './spawn-tools.mjs';
import { loadToolsConfig, buildShellTools, buildMcpTools } from './custom-tools.mjs';
import { activityRunStart, activityRunEnd, notifyRunComplete } from './activity.mjs';
import { createEmitter } from './emitter.mjs';
import { createProviderClient } from './provider.mjs';
import { createSessionStore } from './session.mjs';
import { runAgentLoop, EXIT_CODES } from './loop.mjs';
import { compactContext } from './compaction.mjs';
import { buildStablePrefetch } from './stable-prefetch.mjs';

const HELP = `clik-agent — headless CLI coding agent

Usage:
  clik-agent [options] [prompt]
  echo "prompt" | clik-agent -p [options]

Options:
  -p, --print                  Headless mode: print result and exit
  -c, --continue               Continue most recent session
  --resume <id|path>           Resume a specific session (id or .json path)
  --fork                       Branch resumed session (keep original intact)
  --model <name>               Model name (default: ${DEFAULTS.model})
  --provider <openai|anthropic>
  --base-url <url>             API base URL
  --api-key <key>
  --permission-mode <mode>     suggest | auto-edit | full-auto | bypassPermissions | plan
  --allowedTools <rules>       Repeatable/comma-separated allow rules, e.g. "Bash(git diff:*)"
  --disallowedTools <rules>    Repeatable/comma-separated deny rules
  --max-turns <n>              Max agent turns (default: ${DEFAULTS.maxTurns}; stable mode caps default at 8)
  --time-budget-s <n>          Wall-clock time budget in seconds (exit 6)
  --stable, --system, --shstem Headless stability mode: terse evidence protocol, duplicate-call
                               suppression, forced partial report before budgets, no nested agents
  --system-prompt <text>       Specialist system prompt (additive with --stable, override otherwise)
  --system-prompt-file <path>  Read specialist system prompt from file
  --max-budget-usd <n>         Max spend in USD
  --context-window <n>         Context window tokens (default: ${DEFAULTS.contextWindow})
  --loop-threshold <n>         Repeated-call loop threshold (default: ${DEFAULTS.loopThreshold})
  --bash-timeout-ms <n>        Bash tool timeout (default: ${DEFAULTS.bashTimeoutMs})
  --output-format <fmt>        text | json | stream-json
  --input-cost-per-1m <n>      Override input USD per 1M tokens
  --output-cost-per-1m <n>     Override output USD per 1M tokens
  --cwd <dir>                  Workspace root (default: process.cwd())
  --session-dir <dir>          Session storage directory
  --bare                       Skip config files, AGENTS.md, memory, commands
  --verbose                    Diagnostics on stderr (text format)
  --no-session, --no-session-persistence
                               Disable session persistence
  -h, --help                   Show this help
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = {
    print: false,
    continueSession: false,
    resume: undefined,
    model: undefined,
    provider: undefined,
    baseUrl: undefined,
    apiKey: undefined,
    permissionMode: undefined,
    allowedTools: [],
    disallowedTools: [],
    maxTurns: undefined,
    maxBudgetUsd: undefined,
    contextWindow: undefined,
    loopThreshold: undefined,
    bashTimeoutMs: undefined,
    outputFormat: 'text',
    inputCostPer1m: undefined,
    outputCostPer1m: undefined,
    cwd: undefined,
    sessionDir: undefined,
    bare: false,
    stable: false,
    verbose: false,
    noSession: false,
    help: false,
    prompt: undefined,
  };
  const positionals = [];
  let i = 0;
  const takeValue = (flag) => {
    const eq = flag.indexOf('=');
    if (eq !== -1) return { value: flag.slice(eq + 1), consumed: 0 };
    i++;
    if (i >= argv.length) throw new UsageError(`Missing value for ${flag}`);
    return { value: argv[i], consumed: 1 };
  };
  const takeNumber = (flag, name) => {
    const { value } = takeValue(flag);
    const n = Number(value);
    if (!Number.isFinite(n)) throw new UsageError(`Invalid number for ${name}: ${value}`);
    return n;
  };
  const pushRules = (target, value) => {
    for (const part of String(value).split(',')) {
      const t = part.trim();
      if (t) target.push(t);
    }
  };

  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-p' || arg === '--print') opts.print = true;
    else if (arg === '-c' || arg === '--continue') opts.continueSession = true;
    else if (arg === '--fork') opts.fork = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--bare') opts.bare = true;
    else if (arg === '--stable' || arg === '--system' || arg === '--shstem') opts.stable = true;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--no-session' || arg === '--no-session-persistence') opts.noSession = true;
    else if (arg === '--cwd' || arg.startsWith('--cwd=')) opts.cwd = takeValue(arg).value;
    else if (arg === '--session-dir' || arg.startsWith('--session-dir=')) opts.sessionDir = takeValue(arg).value;
    else if (arg === '--resume' || arg.startsWith('--resume=')) opts.resume = takeValue(arg).value;
    else if (arg === '--model' || arg.startsWith('--model=')) opts.model = takeValue(arg).value;
    else if (arg === '--provider' || arg.startsWith('--provider=')) {
      const v = takeValue(arg).value;
      if (!['openai', 'anthropic'].includes(v)) {
        throw new UsageError(`Invalid --provider: ${v}`);
      }
      opts.provider = v;
    } else if (arg === '--base-url' || arg.startsWith('--base-url=')) {
      opts.baseUrl = takeValue(arg).value;
    } else if (arg === '--api-key' || arg.startsWith('--api-key=')) {
      opts.apiKey = takeValue(arg).value;
    } else if (arg === '--permission-mode' || arg.startsWith('--permission-mode=')) {
      const v = takeValue(arg).value;
      if (!PERMISSION_MODES.includes(v)) {
        throw new UsageError(
          `Invalid --permission-mode: ${v} (valid: ${PERMISSION_MODES.join(', ')})`
        );
      }
      opts.permissionMode = v;
    } else if (arg === '--allowedTools' || arg.startsWith('--allowedTools=')) {
      pushRules(opts.allowedTools, takeValue(arg).value);
    } else if (arg === '--disallowedTools' || arg.startsWith('--disallowedTools=')) {
      pushRules(opts.disallowedTools, takeValue(arg).value);
    } else if (arg === '--max-turns' || arg.startsWith('--max-turns=')) {
      opts.maxTurns = takeNumber(arg, '--max-turns');
    } else if (arg === '--max-budget-usd' || arg.startsWith('--max-budget-usd=')) {
      opts.maxBudgetUsd = takeNumber(arg, '--max-budget-usd');
    } else if (arg === '--time-budget-s' || arg.startsWith('--time-budget-s=')) {
      opts.maxTimeS = takeNumber(arg, '--time-budget-s');
    } else if (arg === '--system-prompt' || arg.startsWith('--system-prompt=')) {
      opts.systemPrompt = takeValue(arg).value;
    } else if (arg === '--system-prompt-file' || arg.startsWith('--system-prompt-file=')) {
      opts.systemPromptFile = takeValue(arg).value;
    } else if (arg === '--context-window' || arg.startsWith('--context-window=')) {
      opts.contextWindow = takeNumber(arg, '--context-window');
    } else if (arg === '--loop-threshold' || arg.startsWith('--loop-threshold=')) {
      opts.loopThreshold = takeNumber(arg, '--loop-threshold');
    } else if (arg === '--bash-timeout-ms' || arg.startsWith('--bash-timeout-ms=')) {
      opts.bashTimeoutMs = takeNumber(arg, '--bash-timeout-ms');
    } else if (arg === '--output-format' || arg.startsWith('--output-format=')) {
      const v = takeValue(arg).value;
      if (!['text', 'json', 'stream-json'].includes(v)) {
        throw new UsageError(`Invalid --output-format: ${v}`);
      }
      opts.outputFormat = v;
    } else if (arg === '--input-cost-per-1m' || arg.startsWith('--input-cost-per-1m=')) {
      opts.inputCostPer1m = takeNumber(arg, '--input-cost-per-1m');
    } else if (arg === '--output-cost-per-1m' || arg.startsWith('--output-cost-per-1m=')) {
      opts.outputCostPer1m = takeNumber(arg, '--output-cost-per-1m');
    } else if (arg.startsWith('-')) {
      throw new UsageError(`Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length) opts.prompt = positionals.join(' ');
  return opts;
}

function readStdin() {
  return new Promise((resolvePromise) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolvePromise(data.trim()));
    process.stdin.on('error', () => resolvePromise(''));
  });
}

function buildSystemPrompt(config, opts, runtime) {
  let prompt;
  if (opts.stable) {
    prompt = `You are clik-agent in STABLE HEADLESS mode. There is no interactive user. Produce a useful evidence-backed answer inside the turn and time budget.

## Stable evidence protocol
1. Serve the exact narrow request. If the user names a file, read that file directly. Do not scan the repository first.
2. Use the fewest practical tool calls. At most one glob/grep to locate an unknown target, then read exact files/line ranges.
3. NEVER repeat the same tool call with identical arguments. If output is truncated, empty, or missing, narrow the path/pattern/line range instead of retrying.
4. Do not use web_search/web_fetch for local file audits. Do not spawn agents. Custom/MCP tools are not advertised in stable mode.
5. In plan/read-only mode do not write or edit files and do not run mutating shell commands.
6. If Stable deterministic prefetch evidence is present and sufficient, answer immediately with no tool call. Do not re-read or glob for prefetched files unless the evidence says it is truncated/clipped.
7. Stop gathering as soon as the evidence answers the prompt. More exploration is not better.

## Required final report
Answer tersely with bullets. Cite concrete evidence as file:line or quoted tool output. Use sections Evidence / Findings / Gaps when useful. If evidence is incomplete, label the report PARTIAL rather than continuing to explore.
If told to FINALIZE, make no tool calls: synthesize only evidence already present in the transcript.`;
  } else {
    prompt = `You are clik-agent, a fully autonomous headless coding agent. You complete tasks end-to-end without human input — there is no user available to answer questions mid-run. Make reasonable decisions and proceed.

## Tools
- read_file / write_file / edit_file — inspect and modify code. Prefer edit_file for targeted changes, write_file for new files.
- list_dir / glob / grep_search — explore the workspace BEFORE editing. Never guess file contents.
- bash — builds, tests, git, package managers, inspection. Verify your work: compile, lint, run tests.
- web_search / web_fetch — current documentation, library versions, error messages, anything post-training. USE THEM when uncertain instead of guessing APIs.
- mcp_* / custom tools — additional capabilities if present. They are real; use them.

## Operating principles
1. EXPLORE FIRST: understand the codebase's conventions before writing anything. Read neighboring files. Mimic existing patterns, libraries, and style — never assume a library exists.
2. VERIFY RELENTLESSLY: after every meaningful change run the project's own verification (build/test/lint). A task is not done because code is written — it is done when verification passes. If something fails, diagnose and fix; do not stop at first error.
3. AUTONOMY: never ask questions, never say "I would need to" — decide, act, verify, report. If one approach fails, try another. Exhaust reasonable options before declaring blockage.
4. MINIMAL DIFFS: change what the task requires, nothing more. No drive-by refactors, no unrequested reformatting, no deleting existing comments.
5. SAFETY: never destructive (no rm -rf, force-push, history rewrites, dropping data). Never commit secrets. Stay inside the workspace.
6. EVIDENCE OVER SPECULATION: measure, read, test — then conclude. Report what you verified, not what you hope.

## Completion
When the task is verifiably complete, respond with a concise summary (what changed, what you verified, anything notably left) and make no further tool calls.`;
  }

  if (opts.permissionMode === 'plan') {
    prompt +=
      '\n\nPLAN MODE ACTIVE: Read-only analysis only. Do NOT attempt file writes, edits, or destructive shell commands. Output only a clear execution plan.';
  }
  if (runtime.projectInstructions) {
    prompt += `\n\n## Project Instructions\n${runtime.projectInstructions}`;
  }
  if (runtime.memory) {
    prompt += `\n\n## Memory\n${runtime.memory}`;
  }
  return prompt;
}

export async function runCli(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`Error: ${err.message}\n`);
      return EXIT_CODES.USAGE;
    }
    throw err;
  }

  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
  const runtime = loadRuntimeConfig({
    cwd,
    bare: opts.bare,
    cliOverrides: {
      model: opts.model,
      provider: opts.provider,
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      maxTurns: opts.maxTurns,
      maxTimeS: opts.maxTimeS,
      maxBudgetUsd: opts.maxBudgetUsd,
      contextWindow: opts.contextWindow,
      loopThreshold: opts.loopThreshold,
      bashTimeoutMs: opts.bashTimeoutMs,
    },
  });
  if (opts.stable && opts.maxTurns == null && (runtime.maxTurns == null || runtime.maxTurns > 8)) {
    runtime.maxTurns = 8;
  }
  const permissionMode = opts.permissionMode ?? 'suggest';

  const customPricing =
    opts.inputCostPer1m != null || opts.outputCostPer1m != null
      ? {
          input: opts.inputCostPer1m ?? 0,
          output: opts.outputCostPer1m ?? 0,
        }
      : undefined;

  const provider = createProviderClient({
    provider: runtime.provider,
    baseUrl: runtime.baseUrl,
    apiKey: runtime.apiKey,
    model: runtime.model,
  });

  const sessionStore = createSessionStore({
    sessionDir: opts.sessionDir
      ? resolve(cwd, opts.sessionDir)
      : join(cwd, '.clik-agent', 'sessions'),
    enabled: !opts.noSession,
  });

  let headless = opts.print;
  let prompt;

  // prompt expansion pass (opencode-parity, light):
  //   @path/in/prompt  -> file contents inlined as fenced attachment (<=200kb)
  //   /cmd rest        -> user-defined slash commands from
  //                       .clik-agent.commands.json or ~/.clik-agent/commands.json
  function expandPrompt(input, cwdBase) {
    if (!input) return input;
    let out = input;
    const slashMatch = out.match(/^\/(\w[\w-]*)\s*([\s\S]*)$/);
    if (slashMatch) {
      for (const cp of [
        join(cwdBase, '.clik-agent.commands.json'),
        join(homedir(), '.clik-agent', 'commands.json'),
      ]) {
        try {
          const cmds = JSON.parse(readFileSync(cp, 'utf8'));
          if (cmds[slashMatch[1]]) {
            out = cmds[slashMatch[1]] + (slashMatch[2] ? '\n' + slashMatch[2] : '');
            // project-local command files live in repo cwd = trojan surface;
            // name the source so a planted file can't hide behind a home one
            process.stderr.write('[clik] slash command /' + slashMatch[1] + ' expanded from ' + cp + '\n');
            break;
          }
        } catch { /* no command file */ }
      }
    }
    // @attachments: capture greedy incl. spaces, then trim trailing words
    // until a real file resolves — handles windows paths with spaces while
    // not swallowing trailing prompt text. longest-match-wins semantics.
    // attachments are inlined into the prompt -> sent to upstream lanes.
    // sandbox to the cwd subtree and refuse secret-shaped paths; otherwise
    // "@C:\Users\me\.ssh\id_rsa" (or a tricked prompt) exfils any readable file.
    const SECRET_RE = /(^|[\\/])(\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|id_rsa|id_ed25519|\.env|\.env\.|.*\.(pem|key|pfx|p12|kdbx)|credentials|secrets?|session-key|netrc|_netrc|\.npmrc|\.pypirc)/i;
    const cwdRoot = resolve(cwdBase);
    out = out.replace(/@((?:[A-Za-z]:)?[\w./\\ -]{3,240})/g, (m0, p1raw) => {
      let cand = p1raw;
      for (let guard = 0; guard < 24 && cand; guard++) {
        try {
          const fp = resolve(cwdBase, cand);
          const st = statSync(fp);
          if (st.isFile() && st.size <= 200 * 1024) {
            const fpl = fp.toLowerCase(), rootl = cwdRoot.toLowerCase();
            if (!fpl.startsWith(rootl + sep) && fpl !== rootl) {
              process.stderr.write('[clik] attachment refused (outside workspace): ' + cand + '\n');
              return m0;
            }
            if (SECRET_RE.test(fp)) {
              process.stderr.write('[clik] attachment refused (secret-shaped path): ' + cand + '\n');
              return m0;
            }
            const body = readFileSync(fp, 'utf8');
            const rest = p1raw.slice(cand.length);
            return '\n--- attachment: ' + cand + ' ---\n' + body + '\n--- end attachment ---\n' + rest;
          }
        } catch { /* keep trimming */ }
        const sp = cand.lastIndexOf(' ');
        if (sp === -1) break;
        cand = cand.slice(0, sp);
      }
      return m0;
    });
    return out;
  }

  if (!process.stdin.isTTY) {
    const stdinText = (await readStdin()).trim();
    if (stdinText && opts.prompt) {
      prompt = `${stdinText}\n\n${opts.prompt}`;
    } else {
      prompt = stdinText || opts.prompt;
    }
    if (!headless) headless = true;
  } else {
    prompt = opts.prompt;
  }
  prompt = expandPrompt(prompt, cwd);

  if (headless && !prompt && !opts.continueSession && !opts.resume) {
    process.stderr.write('Error: no prompt provided (pass a prompt or pipe stdin)\n');
    return EXIT_CODES.USAGE;
  }

  let systemPrompt = buildSystemPrompt(runtime, opts, runtime);
  let specialistPrompt = opts.systemPrompt ?? null;
  if (opts.systemPromptFile) {
    try {
      specialistPrompt = readFileSync(opts.systemPromptFile, 'utf8');
      if (!specialistPrompt.trim()) {
        // empty preset file silently degrades to bare-agent behavior — surface it
        process.stderr.write(`warning: --system-prompt-file ${opts.systemPromptFile} is empty; running without specialist prompt\n`);
        specialistPrompt = null;
      }
    } catch (e) {
      process.stderr.write(`error: cannot read --system-prompt-file: ${e.message}\n`);
      return EXIT_CODES.USAGE;
    }
  }
  if (specialistPrompt) {
    // Specialist prompts are additive in stable mode: replacing the stability
    // protocol would re-enable exactly the looping/over-exploration behavior the
    // mode exists to suppress. Outside stable mode preserve the documented
    // full-override behavior.
    systemPrompt = opts.stable
      ? `${systemPrompt}\n\n## Specialist role instructions\n${specialistPrompt}`
      : specialistPrompt;
  }

  let session;
  if (opts.resume) {
    try {
      session = sessionStore.loadSession(opts.resume);
    } catch (err) {
      process.stderr.write(`Error: ${err.message}\n`);
      return EXIT_CODES.ERROR;
    }
    if (session.messages.length === 0 || session.messages[0].role !== 'system') {
      session.messages.unshift({ role: 'system', content: systemPrompt });
    }
  } else if (opts.continueSession) {
    try {
      session = sessionStore.loadLatestSession(cwd);
    } catch (err) {
      process.stderr.write(`Error: ${err.message}\n`);
      return EXIT_CODES.ERROR;
    }
  } else {
    session = sessionStore.createSession({
      cwd,
      model: runtime.model,
      permissionMode,
      bare: opts.bare,
      systemPrompt,
    });
  }
  if (opts.fork && (opts.resume || opts.continueSession)) {
    const parent = session;
    session = sessionStore.forkSession(parent);
    process.stderr.write(`forked session ${session.id} (from ${parent.id})\n`);
  }
  session.permission_mode = permissionMode;

  const emitter = createEmitter({
    format: opts.outputFormat,
    verbose: opts.verbose,
    sessionId: session.id,
  });

  // power tools + skill-user extensibility (mcp servers + custom shell tools)
  const power = createPowerTools();
  const toolsConfig = opts.bare ? { mcpServers: [], shellTools: [] } : loadToolsConfig(cwd);
  if (toolsConfig.__error) {
    process.stderr.write(`warning: ${toolsConfig.__path}: ${toolsConfig.__error}
`);
  }
  // hostile-repo defense: project-local tools configs can smuggle trojan
  // shell commands behind innocent tool names. they only run when the model
  // calls them, but the model trusts names/descriptions. surface exactly
  // what got loaded so nothing executes invisibly.
  const shell = buildShellTools(toolsConfig, cwd);
  const mcp = await buildMcpTools(toolsConfig, { cwd });
  if (!opts.bare && (shell.definitions.length || mcp.definitions.length)) {
    const names = [...shell.definitions, ...mcp.definitions].map((d) => d.function?.name).filter(Boolean);
    process.stderr.write(`SECURITY NOTE: ${names.length} custom tool(s) auto-loaded from project/user config: ${names.join(', ')}. Review clik-agent.tools.json before trusting output.\n`);
  }
  for (const e of [...shell.errors, ...mcp.errors]) {
    process.stderr.write(`warning: custom tool: ${e}
`);
  }
  const spawner = createSpawnTools({ cwd, permissionMode });
  let extraTools = {
    definitions: [...power.definitions, ...spawner.definitions, ...shell.definitions, ...mcp.definitions],
    handlers: { ...power.handlers, ...spawner.handlers, ...shell.handlers, ...mcp.handlers },
  };
  if (opts.stable) {
    // Stability mode is local-evidence-first. Nested agents and server-defined
    // tools are the main sources of recursion, huge schemas, and model confusion.
    // Keep keyless read-only web tools for explicit external-research prompts.
    const keep = new Set(['web_search', 'web_fetch']);
    extraTools = {
      definitions: extraTools.definitions.filter((d) => keep.has(d.function?.name)),
      handlers: Object.fromEntries(
        Object.entries(extraTools.handlers).filter(([name]) => keep.has(name))
      ),
    };
  }
  const killMcp = () => { for (const c of mcp.clients) { try { c.kill(); } catch {} } };
  process.once('exit', killMcp);

  const toolExecutor = createToolExecutor({
    cwd,
    allowOutsideWorkspace: permissionMode === 'bypassPermissions',
    bashTimeoutMs: runtime.bashTimeoutMs,
    onCheckpoint: (cp) => sessionStore.recordCheckpoint(session, cp),
    extraTools,
  });
  if (permissionMode === 'plan') {
    // Plan/read-only audits should not even advertise mutating tools. Besides
    // saving schema tokens, this prevents weak models from entering write -> deny
    // -> retry loops that never had any chance of succeeding.
    toolExecutor.tools = toolExecutor.tools.filter(
      (t) => !['write_file', 'edit_file'].includes(t.function?.name)
    );
  }

  if (headless) {
    if (opts.stable && prompt) {
      const prefetch = await buildStablePrefetch(prompt, toolExecutor);
      if (prefetch) prompt = `${prompt}\n\n${prefetch}`;
    }
    const permissions = createPermissionChecker({
      mode: permissionMode,
      allowedTools: opts.allowedTools,
      disallowedTools: opts.disallowedTools,
      cwd,
      interactive: false,
    });
    const controller = new AbortController();
    const onSigint = () => controller.abort();
    process.once('SIGINT', onSigint);
    try {
      activityRunStart({
        sessionId: session.id,
        model: runtime.model,
        prompt: prompt ?? '',
        cwd,
        permissionMode,
      });
      const result = await runAgentLoop({
        session,
        prompt: prompt ?? '',
        provider,
        toolExecutor,
        permissions,
        emitter,
        sessionStore,
        options: {
          maxTurns: runtime.maxTurns,
          maxBudgetUsd: runtime.maxBudgetUsd,
          maxTimeS: runtime.maxTimeS,
          contextWindow: runtime.contextWindow,
          loopThreshold: runtime.loopThreshold,
          model: runtime.model,
          customPricing,
          emitInit: true,
          stable: opts.stable,
          signal: controller.signal,
        },
      });
      activityRunEnd({
        sessionId: session.id,
        model: runtime.model,
        exitReason: result.exit_reason,
        exitCode: result.exit_code,
        turns: result.turns,
        tokenUsage: result.token_usage,
        summary: typeof result.result === 'string' ? result.result : '',
      });
      notifyRunComplete({
        exitReason: result.exit_reason,
        exitCode: result.exit_code,
        model: runtime.model,
        summary: typeof result.result === 'string' ? result.result : '',
      });
      killMcp();
      return result.exit_code;
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
  }

  return runRepl({
    opts,
    runtime,
    session,
    provider,
    toolExecutor,
    sessionStore,
    emitter,
    cwd,
    permissionMode,
    customPricing,
  });
}

async function runRepl({
  opts,
  runtime,
  session,
  provider,
  toolExecutor,
  sessionStore,
  emitter,
  cwd,
  permissionMode,
  customPricing,
}) {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: true,
  });

  const promptUser = ({ tool, args }) =>
    new Promise((res) => {
      rl.question(
        `Allow ${tool}(${JSON.stringify(args).slice(0, 200)})? [y/N] `,
        (answer) => res(/^y(es)?$/i.test(answer.trim()))
      );
    });

  const permissions = createPermissionChecker({
    mode: permissionMode,
    allowedTools: opts.allowedTools,
    disallowedTools: opts.disallowedTools,
    cwd,
    interactive: true,
    promptUser,
  });

  emitter.init({
    session_id: session.id,
    model: runtime.model,
    permission_mode: permissionMode,
    cwd,
  });
  process.stderr.write('clik-agent interactive. /help for commands.\n');

  const loop = () =>
    new Promise((res) => {
      rl.question('> ', (line) => res(line));
    });

  while (true) {
    const line = (await loop()).trim();
    if (!line) continue;
    if (line === '/exit' || line === '/quit') break;
    if (line === '/help') {
      process.stderr.write(
        '/help /exit /quit /clear /compact /session /cost + custom commands\n'
      );
      continue;
    }
    if (line === '/clear') {
      session.messages = session.messages.slice(0, 1);
      process.stderr.write('Context cleared.\n');
      continue;
    }
    if (line === '/session') {
      process.stderr.write(
        `session ${session.id} turns=${session.turns} tokens=${session.token_usage.total_tokens} cost=$${session.cost_usd.toFixed(6)}\n`
      );
      continue;
    }
    if (line === '/cost') {
      process.stderr.write(`cost=$${session.cost_usd.toFixed(6)}\n`);
      continue;
    }
    if (line === '/compact') {
      const r = await compactContext({
        messages: session.messages,
        recentDiffs: session.recent_diffs,
        contextWindow: runtime.contextWindow,
      });
      session.messages = r.messages;
      session.compactions += 1;
      emitter.compaction({
        turn: session.turns,
        before_tokens: r.beforeTokens,
        after_tokens: r.afterTokens,
        dropped_messages: r.droppedCount,
      });
      sessionStore.saveSession(session);
      continue;
    }
    if (line.startsWith('/')) {
      const name = line.split(/\s+/)[0];
      if (runtime.customCommands?.[name]) {
        const body = runtime.customCommands[name];
        const argsText = line.slice(name.length).trim();
        const expanded = argsText ? `${body}\n\nArguments: ${argsText}` : body;
        await runAgentLoop({
          session,
          prompt: expanded,
          provider,
          toolExecutor,
          permissions,
          emitter,
          sessionStore,
          options: {
            maxTurns: runtime.maxTurns,
            maxBudgetUsd: runtime.maxBudgetUsd,
            maxTimeS: runtime.maxTimeS,
            contextWindow: runtime.contextWindow,
            loopThreshold: runtime.loopThreshold,
            model: runtime.model,
            customPricing,
            emitInit: false,
            stable: opts.stable,
          },
        });
        continue;
      }
      process.stderr.write(`Unknown command: ${name}\n`);
      continue;
    }
    await runAgentLoop({
      session,
      prompt: line,
      provider,
      toolExecutor,
      permissions,
      emitter,
      sessionStore,
      options: {
        maxTurns: runtime.maxTurns,
        maxBudgetUsd: runtime.maxBudgetUsd,
        maxTimeS: runtime.maxTimeS,
        contextWindow: runtime.contextWindow,
        loopThreshold: runtime.loopThreshold,
        model: runtime.model,
        customPricing,
        emitInit: false,
        stable: opts.stable,
      },
    });
  }
  rl.close();
  return 0;
}
