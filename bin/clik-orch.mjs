#!/usr/bin/env node
// clik-orch — eleven modern multi-agent architectures over clik-agent workers.
// research base: anthropic effective-agents, azure orchestration patterns,
// MoA (wang et al), blackboard (hearsay-II lineage), swarm family.
//
// usage: node bin/clik-orch.mjs <pattern> <spec.json>
//   spec common: { "lane": "power-auto", "timeoutMs": 240000,
//                  "backend": "clik"|"oc", ...pattern fields }
//   backend "oc" runs every cell through `opencode run` (freerouter/<lane>,
//   --auto, JSONL stream) instead of clik-agent.
// patterns:
//   pipeline        steps[] sequential, output feeds next
//   mapreduce       shards[] parallel same-task -> reducer synthesizes
//   router          classifier picks specialist by routes{}
//   orchworkers     orchestrator decomposes -> workers -> synthesize
//   makerchecker    maker+critic loop until PASS or rounds exhausted
//   debate          for/against positions x rounds -> judge verdict
//   moa             layered ensemble: proposers -> refiners -> aggregator
//   blackboard      reactive shared-store workers (boardd-compatible dir)
//   hierarchical    lead -> mid-leads -> workers, summaries bubble up
//   swarm           peers broadcast freely, capped rounds + judge-done
//   autodag         planner authors DAG at runtime, engine runs dep waves
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENT = path.join(here, 'clik-agent.mjs');
const OCEXE = process.env.OPENCODE_EXE ||
  'C:/Users/Tahseen Rizzler/AppData/Roaming/npm/node_modules/@opencode/cli/bin/opencode.exe';

// backend 'oc' runs cells through `opencode run` (freerouter/<lane>) — mature
// env, MCPs, system prompt, tool loop. --format json emits JSONL events; the
// answer is the concatenated text parts.
function ocText(jsonl) {
  const parts = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'text' && ev.part?.text) parts.push(ev.part.text);
    } catch {}
  }
  return parts.join('\n').trim();
}

function agent(prompt, { lane = 'power-auto', preset = null, maxTurns = 20, cwd = process.cwd(), timeoutMs = 240000, backend = 'clik' } = {}) {
  return new Promise((resolve) => {
    let full = prompt;
    if (preset) {
      const pp = path.resolve(here, '..', 'presets', preset + '.md');
      if (fs.existsSync(pp)) full = fs.readFileSync(pp, 'utf8') + '\n\n---\nTASK:\n' + prompt;
    }
    let cmd, args;
    if (backend === 'oc') {
      cmd = OCEXE;
      args = ['run', '--model', `freerouter/${lane}`, '--format', 'json', '--auto', full];
    } else {
      cmd = process.execPath;
      args = [AGENT, '-p', full, '--output-format', 'text', '--max-turns', String(maxTurns)];
      if (lane) args.push('--model', lane);
    }
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    let timedOut = false;
    const killer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('close', code => {
      clearTimeout(killer);
      const text = backend === 'oc' ? ocText(out) : out.trim();
      const status = text.length === 0 ? (timedOut ? 'timed_out' : code === 0 ? 'no_output' : 'crashed')
        : code === 0 ? 'succeeded' : 'crashed';
      resolve({ ok: status === 'succeeded', status, out: text, code, err: err.slice(-300) });
    });
  });
}

const P = {
  // 1. SEQUENTIAL PIPELINE — chained transformations, each step narrow
  async pipeline(spec) {
    let cur = spec.input;
    const trace = [];
    for (const step of spec.steps) {
      const r = await agent(`${step.instruction}\n\nINPUT:\n${cur}`, { ...spec, preset: step.preset, lane: step.lane || spec.lane });
      trace.push({ step: step.name, ok: r.ok });
      if (!r.ok) return { ok: false, failed_at: step.name, trace };
      cur = r.out;
    }
    return { ok: true, result: cur, trace };
  },

  // 2. MAP-REDUCE — parallel shards then synthesis
  async mapreduce(spec) {
    const mapped = await Promise.all(spec.shards.map(shard =>
      agent(`${spec.mapper}\n\nSHARD:\n${shard}`, spec)));
    const good = mapped.filter(r => r.ok).map(r => r.out);
    if (!good.length) return { ok: false, error: 'all mappers failed' };
    const red = await agent(`${spec.reducer}\n\nPARTIAL RESULTS:\n${good.map((g, i) => `--- shard ${i + 1} ---\n${g}`).join('\n\n')}`, spec);
    return { ok: red.ok, result: red.out, shards_done: good.length, shards_total: spec.shards.length };
  },

  // 3. ROUTER — classifier dispatch to specialist
  async router(spec) {
    const cls = await agent(
      `Classify this task into exactly one of: ${Object.keys(spec.routes).join(', ')}.\nReply with ONLY the category name.\n\nTASK:\n${spec.input}`,
      { ...spec, maxTurns: 4 });
    const cat = Object.keys(spec.routes).find(k => cls.out.toLowerCase().includes(k.toLowerCase()));
    if (!cat) return { ok: false, error: 'unclassifiable', raw: cls.out.slice(0, 100) };
    const route = spec.routes[cat];
    const r = await agent(spec.input, { ...spec, lane: route.lane || spec.lane, preset: route.preset });
    return { ok: r.ok, result: r.out, routed_to: cat };
  },

  // 4. ORCHESTRATOR-WORKERS — lead decomposes dynamically
  async orchworkers(spec) {
    const plan = await agent(
      `Decompose this task into 2-4 independent subtasks. Reply as JSON array of strings, nothing else.\n\nTASK:\n${spec.input}`,
      { ...spec, maxTurns: 6 });
    let subs;
    try { subs = JSON.parse(plan.out.match(/\[[\s\S]*\]/)?.[0] || '[]'); } catch { subs = []; }
    if (!subs.length) subs = [spec.input];
    const results = await Promise.all(subs.map(sub => agent(sub, spec)));
    const good = results.filter(r => r.ok).map(r => r.out);
    const synth = await agent(`${spec.synthesize || 'Synthesize these worker results into the final answer:'}\n\n${good.join('\n\n---\n\n')}`, spec);
    return { ok: synth.ok, result: synth.out, subtasks: subs.length };
  },

  // 5. MAKER-CHECKER — iterate until critic passes or rounds out
  async makerchecker(spec) {
    let draft = '';
    const rounds = [];
    for (let round = 1; round <= (spec.rounds || 3); round++) {
      const make = await agent(
        `${spec.maker}${round > 1 ? '\n\nPREVIOUS DRAFT WAS REJECTED. Defects to fix:\n' + draft.defects : ''}`,
        { ...spec, preset: spec.makerPreset });
      if (!make.ok) return { ok: false, error: 'maker failed', rounds };
      const check = await agent(
        `${spec.checker}\n\nDRAFT:\n${make.out}`,
        { ...spec, preset: spec.checkerPreset });
      const pass = /^\s*PASS\b/im.test(check.out) && !/^\s*FAIL\b/im.test(check.out);
      rounds.push({ round, pass });
      if (pass) return { ok: true, result: make.out, rounds };
      draft = { defects: check.out.slice(0, 1500) };
    }
    return { ok: false, error: 'never passed review', rounds };
  },

  // 6. DEBATE/JUDGE — opposing positions, judge verdict
  async debate(spec) {
    let transcript = `MOTION: ${spec.input}\n`;
    let forArg = '', againstArg = '';
    for (let round = 1; round <= (spec.rounds || 2); round++) {
      const f = await agent(`Argue FOR this motion, round ${round}.${againstArg ? ' Rebut this opposing argument: ' + againstArg.slice(0, 600) : ''}\n\nMOTION: ${spec.input}`, spec);
      const a = await agent(`Argue AGAINST this motion, round ${round}.${forArg ? ' Rebut this supporting argument: ' + forArg.slice(0, 600) : ''}\n\nMOTION: ${spec.input}`, spec);
      forArg = f.out; againstArg = a.out;
      transcript += `\nFOR r${round}: ${f.out.slice(0, 800)}\nAGAINST r${round}: ${a.out.slice(0, 800)}\n`;
    }
    const verdict = await agent(`You are the neutral judge. Read the debate transcript and deliver a verdict: which side is right and why, with confidence. Be evidence-driven.\n\n${transcript}`, spec);
    return { ok: verdict.ok, result: verdict.out, rounds: spec.rounds || 2 };
  },

  // 7. MIXTURE-OF-AGENTS — layered ensemble refinement
  async moa(spec) {
    const lanes = spec.lanes || [spec.lane, spec.lane, spec.lane];
    const props = await Promise.all(lanes.map(lane =>
      agent(spec.input, { ...spec, lane })));
    let layerInputs = props.filter(r => r.ok).map(r => r.out);
    if (!layerInputs.length) return { ok: false, error: 'all proposers failed' };
    for (let layer = 1; layer <= (spec.layers || 1); layer++) {
      const refined = await Promise.all(layerInputs.map(() =>
        agent(`You are shown multiple draft answers to the same question. Produce a BETTER answer synthesizing their strengths.\n\nQUESTION: ${spec.input}\n\nDRAFTS:\n${layerInputs.map((d, i) => `--- draft ${i + 1} ---\n${d.slice(0, 1200)}`).join('\n\n')}`, spec)));
      layerInputs = refined.filter(r => r.ok).map(r => r.out);
      if (!layerInputs.length) return { ok: false, error: `refiner layer ${layer} collapsed` };
    }
    const agg = await agent(`Aggregate into the single best final answer:\n\n${layerInputs.map((d, i) => `--- candidate ${i + 1} ---\n${d.slice(0, 1500)}`).join('\n\n')}`, spec);
    return { ok: agg.ok, result: agg.out, layers: (spec.layers || 1) + 1 };
  },

  // 8. BLACKBOARD — reactive shared store; workers read+write board file
  async blackboard(spec) {
    const boardPath = spec.board || path.join(process.cwd(), 'blackboard.md');
    if (!fs.existsSync(boardPath)) fs.writeFileSync(boardPath, `# blackboard\n\nGOAL: ${spec.input}\n\n`);
    const workers = spec.workers || [{ name: 'w1' }, { name: 'w2' }];
    const cycles = spec.cycles || 2;
    for (let c = 0; c < cycles; c++) {
      for (const w of workers) {
        const cur = fs.readFileSync(boardPath, 'utf8');
        const r = await agent(
          `You are worker ${w.name} on a blackboard system. Read the board, contribute your specialist step (${w.role || 'general problem-solving'}). Reply with ONLY the text to append, or exactly NOTHING if board complete.\n\nBOARD:\n${cur.slice(-4000)}`,
          { ...spec, preset: w.preset, lane: w.lane || spec.lane, maxTurns: 10 });
        if (r.ok && r.out.trim() && !/^NOTHING/i.test(r.out.trim())) {
          fs.appendFileSync(boardPath, `\n## ${w.name} cycle ${c + 1}\n${r.out.slice(0, 1500)}\n`);
        }
      }
    }
    return { ok: true, result: fs.readFileSync(boardPath, 'utf8'), board: boardPath };
  },

  // 9. HIERARCHICAL — lead -> mid-leads -> workers, summaries bubble up
  async hierarchical(spec) {
    const lead = await agent(
      `You are the top lead. Split this mission into 2-3 TEAM assignments. Reply JSON array of {"team":"name","mission":"..."} only.\n\nMISSION:\n${spec.input}`,
      { ...spec, maxTurns: 6 });
    let teams;
    try { teams = JSON.parse(lead.out.match(/\[[\s\S]*\]/)?.[0] || '[]'); } catch { teams = []; }
    if (!teams.length) teams = [{ team: 'sole', mission: spec.input }];
    const teamResults = await Promise.all(teams.map(async t => {
      const mid = await agent(`You are mid-lead of team ${t.team}. Split into 2 concrete worker actions. JSON array of strings only.\n\nTEAM MISSION: ${t.mission}`, { ...spec, maxTurns: 5 });
      let acts;
      try { acts = JSON.parse(mid.out.match(/\[[\s\S]*\]/)?.[0] || '[]'); } catch { acts = [t.mission]; }
      if (!Array.isArray(acts) || !acts.length) acts = [t.mission];
      const wr = await Promise.all(acts.slice(0, 3).map(a => agent(String(a), spec)));
      const good = wr.filter(x => x.ok).map(x => x.out);
      const summary = await agent(`Summarize team ${t.team} results for the top lead, 3 sentences max:\n${good.join('\n---\n').slice(0, 2500)}`, { ...spec, maxTurns: 4 });
      return { team: t.team, summary: summary.out };
    }));
    const final = await agent(`You are the top lead. Combine team summaries into the final deliverable:\n\n${teamResults.map(t => `TEAM ${t.team}:\n${t.summary}`).join('\n\n')}`, spec);
    return { ok: final.ok, result: final.out, teams: teams.length };
  },

  // 10. SWARM — peers broadcast to shared transcript, judge declares done
  async swarm(spec) {
    const peers = spec.peers || [{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }];
    let transcript = `OPEN PROBLEM: ${spec.input}\n`;
    let round = 0;
    while (round < (spec.maxRounds || 3)) {
      round++;
      const posts = await Promise.all(peers.map(p =>
        agent(`You are swarm peer ${p.name} (${p.angle || 'free thinker'}). Read the swarm transcript. Post your next contribution: build on or challenge others. 2-4 sentences.\n\n${transcript.slice(-3500)}`, { ...spec, lane: p.lane || spec.lane, maxTurns: 4 })));
      posts.forEach((r, i) => { if (r.ok) transcript += `\n[${peers[i].name} r${round}]: ${r.out.slice(0, 500)}\n`; });
      const judge = await agent(`You are the swarm judge. Has this swarm reached a solid converged answer? Reply DONE: <answer> or CONTINUE.\n\n${transcript.slice(-3000)}`, { ...spec, maxTurns: 4 });
      if (/DONE:/i.test(judge.out)) {
        return { ok: true, result: judge.out.replace(/^[\s\S]*?DONE:\s*/i, ''), rounds: round };
      }
    }
    return { ok: false, error: 'no convergence in round cap', result: transcript.slice(-2000), rounds: round };
  },

  // 11. AUTODAG — planner agent authors the workflow DAG at runtime, engine
  // executes it in parallel dependency waves. Evidence: runtime-generated
  // workflows outperform every fixed topology (BenchAgent/WorkflowArena).
  // Production upgrades (Sophon/Cogitator/durable-workflow parity):
  //   - per-node retry (spec.retries or node.retries), timeout-aware status
  //   - failure policy per node: "continue" (feed [FAILED] downstream) |
  //     "skip_dependents" (BFS-skip transitives) | "stop". spec.onFailure default.
  //   - structured dep context: {id,status,output} JSON, not prose
  //   - checkpoint after every wave to orch-runs/<ts>-autodag/checkpoint.json;
  //     spec.resume = <rundir> loads prior done-map, skips finished nodes
  async autodag(spec) {
    const runDir = spec.resume || path.join(process.cwd(),
      'orch-runs', `${Date.now()}-autodag`);
    fs.mkdirSync(runDir, { recursive: true });
    let nodes, done = {};
    if (spec.resume) {
      const ck = JSON.parse(fs.readFileSync(path.join(runDir, 'checkpoint.json'), 'utf8'));
      nodes = ck.nodes; done = ck.done || {};
      console.error(`[autodag] resumed ${runDir}: ${Object.keys(done).length} nodes already done`);
    }
    if (!nodes) {
      const plan = await agent(
        `You are a workflow planner. Decompose this task into a DAG of worker steps.\n` +
        `Reply with ONLY a JSON array: [{"id":"a","task":"...","deps":[]}, ...] — ` +
        `max ${spec.maxNodes || 5} nodes, deps = ids that must finish first. Leaf-most node = final deliverable assembly.\n\nTASK:\n${spec.input}`,
        { ...spec, maxTurns: 6 });
      try { nodes = JSON.parse(plan.out.match(/\[[\s\S]*\]/)?.[0] || '[]'); } catch { nodes = []; }
      if (!Array.isArray(nodes) || !nodes.length) nodes = [{ id: 'sole', task: spec.input, deps: [] }];
      fs.writeFileSync(path.join(runDir, 'plan.json'), JSON.stringify(nodes, null, 2));
    }
    const byId = new Map(nodes.map(n => [String(n.id), n]));
    const skipped = new Set();
    const pending = new Set([...byId.keys()].filter(id => done[id] === undefined));
    const waves = [];
    const checkpoint = () => fs.writeFileSync(path.join(runDir, 'checkpoint.json'),
      JSON.stringify({ nodes, done, skipped: [...skipped], at: new Date().toISOString() }, null, 2));
    checkpoint();
    // mark dependents skipped (BFS over reverse edges)
    const skipDependents = (badId) => {
      let changed = true;
      while (changed) {
        changed = false;
        for (const n of nodes) {
          const id = String(n.id);
          if (pending.has(id) && !skipped.has(id) &&
              (n.deps || []).some(d => skipped.has(String(d)) || String(d) === badId)) {
            skipped.add(id); pending.delete(id); done[id] = '(skipped: upstream failed)'; changed = true;
          }
        }
      }
    };
    let stopped = false, guard = 0;
    while (pending.size && !stopped && guard++ < 10) {
      let wave = [...pending].filter(id =>
        (byId.get(id)?.deps || []).every(d => done[String(d)] !== undefined));
      if (!wave.length) wave = [[...pending][0]]; // dep cycle -> force first
      waves.push(wave);
      await Promise.all(wave.map(async id => {
        const n = byId.get(id);
        const depCtx = (n.deps || []).map(d =>
          JSON.stringify({ id: String(d), status: done[String(d)]?.startsWith('(') ? 'failed' : 'ok', output: done[String(d)] ?? null }))
          .join('\n');
        const policy = n.onFailure || spec.onFailure || 'continue';
        const maxTry = (n.retries ?? spec.retries ?? 0) + 1;
        let r;
        for (let attempt = 1; attempt <= maxTry; attempt++) {
          r = await agent(
            `${n.task}${depCtx ? '\n\nDEPENDENCY RESULTS (structured, may contain failed entries — tolerate partials):\n' + depCtx : ''}`,
            spec);
          if (r.ok) break;
        }
        done[id] = r.ok ? r.out : `(${r.status || 'failed'}: ${r.err || 'no output'})`;
        pending.delete(id);
        if (!r.ok) {
          if (policy === 'stop') { stopped = true; }
          else if (policy === 'skip_dependents') { skipDependents(id); }
        }
      }));
      checkpoint();
    }
    if (stopped) for (const id of pending) { done[id] = '(stopped: upstream failure policy)'; }
    const leaves = nodes.filter(n => !nodes.some(m => (m.deps || []).map(String).includes(String(n.id))));
    const goodLeaves = leaves.filter(l => !String(done[String(l.id)] || '').startsWith('('));
    let finalText = '';
    if (goodLeaves.length === 1) finalText = done[String(goodLeaves[0].id)];
    else if (goodLeaves.length > 1)
      finalText = (await agent(`Combine into final deliverable:\n\n${goodLeaves.map(l => `--- ${l.id} ---\n${done[String(l.id)]}`).join('\n\n')}`, spec)).out;
    const statuses = Object.fromEntries(Object.entries(done).map(([k, v]) => [k, String(v).startsWith('(') ? 'failed' : 'ok']));
    fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify({ result: finalText, statuses }, null, 2));
    return { ok: !!finalText, result: finalText, dag: nodes.map(n => n.id), waves: waves.length,
             skipped: [...skipped], statuses, runDir };
  },
};

const [pattern, specFile] = process.argv.slice(2);
if (!pattern || !P[pattern]) {
  console.error(`usage: node bin/clik-orch.mjs <${Object.keys(P).join('|')}> <spec.json>`);
  process.exit(2);
}
const spec = specFile && fs.existsSync(specFile) ? JSON.parse(fs.readFileSync(specFile, 'utf8')) : {};
const t0 = Date.now();
const result = await P[pattern](spec);
console.log(JSON.stringify({ pattern, ms: Date.now() - t0, ...result }, null, 2));
