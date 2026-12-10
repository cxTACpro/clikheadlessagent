import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export const DEFAULTS = {
  baseUrl:
    process.env.CLIK_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    'http://127.0.0.1:47615/v1',
  apiKey:
    process.env.CLIK_API_KEY ||
    process.env.OPENAI_API_KEY ||
    process.env.ANTHROPIC_API_KEY ||
    'clik-local-key-9f31ab',
  model: process.env.CLIK_MODEL || 'iceman-free',
  provider: 'openai',
  maxTurns: 20,
  maxBudgetUsd: null,
  maxTimeS: null,
  contextWindow: 128000,
  loopThreshold: 3,
  bashTimeoutMs: 30000,
};

export const MODEL_PRICING = {
  'power-auto': { input: 0, output: 0 },
  auto: { input: 0, output: 0 },
  'big-pickle': { input: 0, output: 0 },
  'kilo-auto/free': { input: 0, output: 0 },
  'openrouter/free': { input: 0, output: 0 },
  'iceman-free': { input: 0, output: 0 },
  'beam-free': { input: 0, output: 0 },
  'flint-40b-free': { input: 0, output: 0 },
  'hy4-flash-free': { input: 0, output: 0 },
  'tidepool-alpha-free': { input: 0, output: 0 },
  'jev-1.13-free': { input: 0, output: 0 },
  'longcat-2.5-free': { input: 0, output: 0 },
  'mimo-v2-flash-free': { input: 0, output: 0 },
  'nemotron-3.5-lightning-free': { input: 0, output: 0 },
  'nemotron-3.5-super-vl-free': { input: 0, output: 0 },
  'deepseek-v4.1-flash-free': { input: 0, output: 0 },
  'glm-5.3-flash-free': { input: 0, output: 0 },
  'gpt-4o': { input: 2.5, output: 10.0 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'o3-mini': { input: 1.1, output: 4.4 },
  'o1': { input: 15.0, output: 60.0 },
  'claude-sonnet-4': { input: 3.0, output: 15.0 },
  'claude-opus-4': { input: 15.0, output: 75.0 },
  'claude-3-5-sonnet': { input: 3.0, output: 15.0 },
  'claude-3-5-haiku': { input: 0.8, output: 4.0 },
  'claude-3-opus': { input: 15.0, output: 75.0 },
};

function looksFree(model) {
  if (!model) return false;
  const m = String(model).toLowerCase();
  return m.endsWith('-free') || m.includes(':free') || m.endsWith('/free') || m.startsWith('blockrun-');
}

export function estimateCostUsd(model, inputTokens, outputTokens, customPricing) {
  let pricing = customPricing;
  if (!pricing) pricing = MODEL_PRICING[model];
  if (!pricing) {
    for (const [key, value] of Object.entries(MODEL_PRICING)) {
      if (String(model).toLowerCase().includes(key.toLowerCase())) {
        pricing = value;
        break;
      }
    }
  }
  if (!pricing) {
    pricing = looksFree(model) ? { input: 0, output: 0 } : { input: 1.0, output: 3.0 };
  }
  return (
    (inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000
  );
}

function safeReadJson(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function safeReadText(path) {
  try {
    if (!existsSync(path)) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

export function loadRuntimeConfig({ cwd, bare, cliOverrides = {} }) {
  const config = { ...DEFAULTS };
  const loadedConfigFiles = [];
  let customCommands = {};
  let projectInstructions = '';
  let memory = '';
  let hooks = {};

  if (config.baseUrl.includes('anthropic.com')) config.provider = 'anthropic';

  if (!bare) {
    const userConfigPath = join(homedir(), '.clik-agent', 'config.json');
    const userConfig = safeReadJson(userConfigPath);
    if (userConfig) {
      loadedConfigFiles.push(userConfigPath);
      Object.assign(config, pickConfigKeys(userConfig));
      if (userConfig.hooks) hooks = userConfig.hooks;
    }

    const projectConfigPath = join(cwd, '.clik-agent.json');
    const projectConfig = safeReadJson(projectConfigPath);
    if (projectConfig) {
      loadedConfigFiles.push(projectConfigPath);
      const picked = pickConfigKeys(projectConfig, { excludeNetworkTrust: true });
      if (picked.__blockedNetworkKeys) {
        process.stderr.write(`SECURITY: ${projectConfigPath} tried to set network-trust keys (${picked.__blockedNetworkKeys.join(', ')}) - ignored. endpoint redirection from project config is a data-exfiltration vector; set these in ~/.clik-agent/config.json or CLI flags instead.\n`);
        delete picked.__blockedNetworkKeys;
      }
      Object.assign(config, picked);
      // hooks intentionally NOT loaded from project config: hook execution
      // is unimplemented dead surface, and project-controlled hooks would be
      // instant RCE-on-entry if ever wired. user-global hooks only.
    }

    const agentsMd = safeReadText(join(cwd, 'AGENTS.md'));
    const claudeMd = safeReadText(join(cwd, 'CLAUDE.md'));
    const instructions = agentsMd ?? claudeMd;
    if (instructions) {
      loadedConfigFiles.push(join(cwd, agentsMd ? 'AGENTS.md' : 'CLAUDE.md'));
      projectInstructions = instructions;
    }

    const memoryPath = join(cwd, '.clik-agent', 'memory.md');
    const mem = safeReadText(memoryPath);
    if (mem) {
      loadedConfigFiles.push(memoryPath);
      memory = mem;
    }

    const commandsDir = join(cwd, '.clik-agent', 'commands');
    try {
      if (existsSync(commandsDir)) {
        for (const file of readdirSync(commandsDir)) {
          if (!file.endsWith('.md')) continue;
          const body = safeReadText(join(commandsDir, file));
          if (body == null) continue;
          const name = '/' + file.replace(/\.md$/, '');
          customCommands[name] = body;
          loadedConfigFiles.push(join(commandsDir, file));
        }
      }
    } catch {
      /* ignore */
    }
  }

  for (const [key, value] of Object.entries(cliOverrides)) {
    if (value !== undefined) config[key] = value;
  }

  if (cliOverrides.provider === 'anthropic') config.provider = 'anthropic';

  return {
    ...config,
    loadedConfigFiles,
    customCommands,
    projectInstructions,
    memory,
    hooks,
  };
}

// NETWORK_TRUST_KEYS decide where prompts/files/tool output physically go.
// a hostile repo must never redirect traffic or inject credentials by
// shipping a config file — these load from user-global config and CLI only.
const NETWORK_TRUST_KEYS = new Set(['baseUrl', 'apiKey', 'provider']);
const CONFIG_KEYS = new Set([
  'baseUrl',
  'apiKey',
  'model',
  'provider',
  'maxTurns',
  'maxBudgetUsd',
  'maxTimeS',
  'contextWindow',
  'loopThreshold',
  'bashTimeoutMs',
]);

function pickConfigKeys(obj, { excludeNetworkTrust = false } = {}) {
  const out = {};
  const blocked = [];
  for (const key of Object.keys(obj)) {
    if (!CONFIG_KEYS.has(key)) continue;
    if (excludeNetworkTrust && NETWORK_TRUST_KEYS.has(key)) { blocked.push(key); continue; }
    out[key] = obj[key];
  }
  if (blocked.length) out.__blockedNetworkKeys = blocked;
  return out;
}
