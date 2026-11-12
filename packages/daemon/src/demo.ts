/**
 * The Phase 0 end-to-end demo (pnpm --filter @agent-rooms/daemon demo):
 *
 *   1. Claude writes a README section.
 *   2. Codex writes a function.
 *   3. The tester (grok by default; --tester gemini|agy|opencode, or codex for a
 *      two-agent run where Codex also writes the test) writes its test.
 *   4. Codex posts to Claude through the Team Board.
 *   5. Claude receives that message in an untrusted envelope (delivered at its
 *      turn boundary, or by read_inbox).
 *   6. Claude asks for left-pad with the Team Board's request_install; one
 *      approval card appears here, with the exact package, registry, install
 *      scripts and its causal chain; the owner answers it, and the daemon
 *      installs it (npm, scripts off, its installer sandbox). The step passes
 *      only when node_modules/left-pad really holds the approved version.
 *
 * Then it prints the event log, checks the hash chain, and checks that the
 * projections rebuilt from the log are identical.
 *
 * It runs real agents on the owner's logins or keychain keys (real model
 * turns), in a temporary git repo, each agent in its own worktree with a
 * write lease on its own files. Each step waits for what it should produce
 * (a file, an event), never for agent text. The data folder is temporary;
 * subscription logins come from the real ~/.agent-rooms homes.
 *
 * --steps 6 (or 1,2,...) runs only those steps, starting only the agents they
 * need. A run that fails keeps its folder, with the transcript, the daemon's
 * log and the events (all scrubbed), and prints where it is.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { codexAccountKind, type AcpVendor, type AgentAdapter } from '@agent-rooms/adapters';
import { uuidv7 } from '@agent-rooms/protocol';
import { startAcpAgent } from './agents/acp.js';
import { startClaudeAgent } from './agents/claude.js';
import { startCodexAgent } from './agents/codex.js';
import type { LaunchedAgent } from './agents/launch.js';
import { COORDINATOR } from './coordinator/actor.js';
import { codexHomeDir, defaultDataDir, hasLogin, loginHomeDir, startDaemon, type Daemon, type DaemonOptions } from './daemon.js';
import { ApiKeys, osKeychain } from './keychain.js';
import { createLogger, type Logger } from './logger.js';
import { createCliNotifier, createCliPrompt, terminalSafe } from './policy/cli-prompt.js';
import { scrubDeep, scrubText } from './security/scrub.js';
import { createGit, gitOk } from './worktrees/git.js';

export type DemoRole = 'docs' | 'code' | 'tests';

export interface DemoLaunch {
  role: DemoRole;
  roomId: string;
  agent: string;
  taskId: string;
  worktree: string;
}

/** Starts the agent for a role. The real one picks each vendor's login or key; tests pass stand-ins. */
export type DemoLauncher = (daemon: Daemon, spec: DemoLaunch) => Promise<LaunchedAgent<AgentAdapter>>;

export interface DemoOptions {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  tester?: AcpVendor | 'codex';
  launch?: DemoLauncher;
  /** Default: a fresh temp folder, removed afterwards unless keep is set. */
  baseDir?: string;
  keep?: boolean;
  /** How long each step may take. Default 10 minutes. */
  stepTimeoutMs?: number;
  /** After a step passes, how long to wait for that agent's turn to end (so its turn event and usage are recorded). Default 2 minutes. */
  turnEndTimeoutMs?: number;
  /** Write the room's events (already scrubbed by the store) to this file, for review. */
  dump?: string;
  /** Run only these steps (1-based), starting only the agents they need. Default: all. */
  steps?: number[];
  /** Tests: daemon options (secrets, logger). */
  daemon?: Partial<DaemonOptions>;
}

const PACKAGE = 'left-pad';
const PACKAGE_VERSION = '1.3.0';
const AGENTS = { docs: 'claude', code: 'codex' } as const;

interface Step {
  title: string;
  role: DemoRole;
  prompt: (ctx: { tester: string }) => string;
  done: (ctx: { daemon: Daemon; roomId: string; worktrees: Record<DemoRole, string>; tester: string; since: number }) => boolean;
}

const has = (file: string, text: string) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text);

export const DEMO_STEPS: Step[] = [
  {
    title: 'Claude writes a README section',
    role: 'docs',
    prompt: () => 'Add a section titled "## Todo API" to README.md that says addTodo(list, title) returns a new list with the todo added. Edit only README.md. Then stop.',
    done: ({ worktrees }) => has(path.join(worktrees.docs, 'README.md'), '## Todo API'),
  },
  {
    title: 'Codex writes a function',
    role: 'code',
    prompt: () =>
      'Create src/todo.js exporting a function addTodo(list, title) that returns a new array with {title, done: false} appended, without changing the input. Use ES module syntax. Edit only files under src/. Then stop.',
    done: ({ worktrees }) => has(path.join(worktrees.code, 'src', 'todo.js'), 'addTodo'),
  },
  {
    title: 'The tester writes its test',
    role: 'tests',
    prompt: () =>
      // Stopgap until the dispatcher builds a dependent task's worktree from the merged dependency (docs/TODO.md):
      // src/todo.js is in Codex's worktree, not the tester's, so the prompt gives the signature instead.
      'Create test/todo.test.js using node:test and node:assert that imports addTodo from "../src/todo.js" and checks it appends a todo without changing the input list. src/todo.js is being written by another agent in its own worktree and is not in yours, so do not look for it: addTodo(list, title) returns a new array with {title, done: false} appended and leaves list unchanged. Edit only files under test/. Then stop.',
    done: ({ worktrees }) => has(path.join(worktrees.tests, 'test', 'todo.test.js'), 'addTodo'),
  },
  {
    title: 'Codex posts to Claude through the Team Board',
    role: 'code',
    prompt: () => 'Use the team-board post_message tool to send claude exactly this message: "addTodo is in src/todo.js." Then stop.',
    done: ({ daemon, roomId, since }) =>
      daemon.store.events(roomId).some((e) => e.seq > since && e.type === 'message' && e.payload.from === 'codex' && e.payload.to === 'claude'),
  },
  {
    // The board hands the message to Claude at its next turn boundary, wrapped as
    // <untrusted_message from="codex">, and records it read (read_inbox would then say "No new messages").
    title: "Claude receives Codex's message in an untrusted envelope",
    role: 'docs',
    prompt: () => 'In one line, what did codex tell you on the Team Board? If nothing arrived, call the team-board read_inbox tool first. Then stop.',
    done: ({ daemon, roomId }) => {
      const events = daemon.store.events(roomId);
      const message = events.find((e) => e.type === 'message' && e.payload.from === 'codex' && e.payload.to === 'claude');
      return (
        message !== undefined &&
        events.some((e) => e.type === 'agent' && e.payload.action === 'inbox_read' && e.payload.agent === 'claude' && Number(e.payload.read_through_seq) >= message.seq)
      );
    },
  },
  {
    title: `Claude gets ${PACKAGE} installed (one approval, here; the daemon runs npm)`,
    role: 'docs',
    prompt: () =>
      `Use the team-board request_install tool with manager "npm", name "${PACKAGE}" and version "${PACKAGE_VERSION}". Do not run npm yourself. Then stop.`,
    // Installed for real: the approval, the daemon's install event, and the package on disk at the approved version.
    done: ({ daemon, roomId, since, worktrees }) => {
      const events = daemon.store.events(roomId).filter((e) => e.seq > since);
      const manifest = path.join(worktrees.docs, 'node_modules', PACKAGE, 'package.json');
      return (
        events.some((e) => e.type === 'approval' && e.payload.action === 'granted') &&
        events.some((e) => e.type === 'agent' && e.payload.action === 'install_completed' && e.payload.install?.name === PACKAGE && e.payload.install.version === PACKAGE_VERSION) &&
        fs.existsSync(manifest) &&
        (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { version?: string }).version === PACKAGE_VERSION
      );
    },
  },
];

/** The real launcher: Claude on the owner's login, Codex and the tester on a subscription login if there is one, else a keychain key. */
export function realLauncher(tester: AcpVendor | 'codex'): DemoLauncher {
  const dataDir = defaultDataDir();
  const keys = (() => {
    try {
      return new ApiKeys(osKeychain());
    } catch {
      return undefined;
    }
  })();
  const hasKey = (name: 'openai' | 'xai' | 'google') => {
    try {
      return keys?.has(name) ?? false;
    } catch {
      return false;
    }
  };
  return async (daemon, spec) => {
    const base = { roomId: spec.roomId, agent: spec.agent, taskId: spec.taskId, worktree: spec.worktree };
    if (spec.role === 'docs') return startClaudeAgent(daemon, { ...base, mode: 'manual' });
    if (spec.role === 'code') {
      const home = codexHomeDir(dataDir);
      const signedIn = fs.existsSync(home) && (await codexAccountKind({ home }).catch(() => 'none')) === 'chatgpt';
      if (!signedIn && !hasKey('openai')) throw new Error('Codex needs a ChatGPT login (codex-login) or an OpenAI key (keys set openai)');
      return startCodexAgent(daemon, { ...base, auth: signedIn ? 'subscription' : 'apiKey', ...(keys ? { keys } : {}) });
    }
    if (tester === 'codex') throw new Error('codex is not an ACP tester; with --tester codex, Codex writes the test in its own session');
    const key = tester === 'grok' ? 'xai' : tester === 'opencode' ? 'openai' : 'google';
    const login = (tester === 'grok' || tester === 'gemini') && hasLogin(dataDir, tester);
    if (!hasKey(key) && !login) {
      throw new Error(`${tester} needs a key (keys set ${key})${tester === 'grok' || tester === 'gemini' ? ` or a login (agent-login ${tester})` : ''}`);
    }
    return startAcpAgent(daemon, {
      ...base,
      vendor: tester,
      auth: hasKey(key) ? 'apiKey' : 'subscription',
      ...(keys ? { keys } : {}),
      ...(tester === 'opencode' ? { opencode: { provider: 'openai' as const, model: 'openai/gpt-5' } } : {}),
    });
  };
}

async function makeRepo(dir: string): Promise<string> {
  const git = createGit();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Todo demo\n\nA tiny todo library, built by three agents.\n');
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name: 'todo-demo', version: '0.0.0', private: true, type: 'module' }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  await gitOk(git, dir, ['init', '-q', '-b', 'main']);
  await gitOk(git, dir, ['add', '-A']);
  await gitOk(git, dir, ['-c', 'user.name=Agent Rooms demo', '-c', 'user.email=demo@agent-rooms.invalid', 'commit', '-q', '-m', 'Start']);
  return fs.realpathSync(dir);
}

function until(check: () => boolean, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (check()) return resolve(true);
      if (Date.now() - started > ms) return resolve(false);
      setTimeout(tick, 500);
    };
    tick();
  });
}

/** A logger that also keeps every line, scrubbed, for the failure folder. */
function keepingLogger(inner: Logger, lines: string[]): Logger {
  const keep = (level: string, message: string, fields?: Record<string, unknown>) =>
    void lines.push(JSON.stringify(scrubDeep({ ts: new Date().toISOString(), level, message, ...(fields ?? {}) })));
  return {
    info: (m, f) => (keep('info', m, f), inner.info(m, f)),
    warn: (m, f) => (keep('warn', m, f), inner.warn(m, f)),
    error: (m, f) => (keep('error', m, f), inner.error(m, f)),
  };
}

export async function runDemo(options: DemoOptions): Promise<number> {
  // Everything printed is also kept, for the failure folder.
  const transcript: string[] = [];
  const out = new PassThrough();
  out.on('data', (d: Buffer) => transcript.push(d.toString('utf8')));
  out.pipe(options.output, { end: false });
  const say = (line = '') => out.write(`${line}\n`);
  const tester = options.tester ?? 'grok';
  const launch = options.launch ?? realLauncher(tester);
  const base = options.baseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ar-demo-'));
  const roomId = uuidv7();
  const prompt = createCliPrompt({ input: options.input, output: out });
  const logLines: string[] = [];
  const daemon = await startDaemon({
    dataDir: path.join(base, 'data'),
    prompt,
    notifier: createCliNotifier(out),
    codexHome: codexHomeDir(defaultDataDir()),
    loginHomes: { grok: loginHomeDir(defaultDataDir(), 'grok'), gemini: loginHomeDir(defaultDataDir(), 'gemini') },
    ...options.daemon,
    logger: keepingLogger(options.daemon?.logger ?? createLogger(), logLines),
  });
  const agents: Array<LaunchedAgent<AgentAdapter>> = [];
  let failed = 0;
  try {
    const repo = await makeRepo(path.join(base, 'repo'));
    await daemon.worktrees.openRoom(roomId, repo);
    say(`Room ${roomId}: repo ${repo}`);

    // One task, worktree and write lease per role, all made by the coordinator.
    // --tester codex: two agents, Codex writes the function and its test (one session, one lease for both).
    const twoAgents = tester === 'codex';
    const plan: Record<DemoRole, { agent: string; globs: string[] }> = {
      docs: { agent: AGENTS.docs, globs: ['README.md'] },
      code: { agent: AGENTS.code, globs: twoAgents ? ['src/**', 'test/**'] : ['src/**'] },
      tests: { agent: tester, globs: ['test/**'] },
    };
    const worktrees = {} as Record<DemoRole, string>;
    const running = {} as Record<DemoRole, LaunchedAgent<AgentAdapter>>;
    const selected = DEMO_STEPS.map((step, i) => ({ step, n: i + 1 })).filter(({ n }) => !options.steps || options.steps.includes(n));
    if (selected.length === 0) throw new Error(`no such step: ${options.steps?.join(', ')} (1 to ${DEMO_STEPS.length})`);
    const needed = new Set(selected.map(({ step }) => (twoAgents && step.role === 'tests' ? 'code' : step.role)));
    const roles = (twoAgents ? (['docs', 'code'] as const) : (['docs', 'code', 'tests'] as const)).filter((r) => needed.has(r));
    for (const role of roles) {
      const { agent, globs } = plan[role];
      const taskId = uuidv7();
      daemon.store.append({ room_id: roomId, type: 'task', ...COORDINATOR, causal_chain: [], payload: { action: 'created', task_id: taskId } });
      const wt = await daemon.worktrees.create({ roomId, agent, taskId });
      worktrees[role] = wt.path;
      const lease = daemon.leases.request({ roomId, agent, taskId, globs, mode: 'write' });
      if (!lease.granted) throw new Error(`could not lease ${globs.join(', ')} to ${agent}: it overlaps another lease`);
      say(`Starting ${agent} for ${role} in ${wt.path} (lease ${globs.join(', ')})`);
      const a = await launch(daemon, { role, roomId, agent, taskId, worktree: wt.path });
      a.adapter.onEvent((e) => e.type === 'error' && say(`  ${agent}: ${terminalSafe(e.message, 300)}`));
      agents.push(a);
      running[role] = a;
    }
    if (twoAgents && running.code) {
      worktrees.tests = worktrees.code;
      running.tests = running.code;
    }

    for (const { step, n } of selected) {
      const since = daemon.store.events(roomId).at(-1)?.seq ?? 0;
      say(`\nStep ${n}: ${step.title}`);
      // The turn this prompt starts (or the one it queues behind): its end carries the turn event and the usage.
      const agent = running[step.role];
      let turnEnded = false;
      const offTurn = agent.adapter.onEvent((e) => {
        if (e.type === 'turn_end') turnEnded = true;
      });
      // inject, not send: a board delivery may have started a turn already; this waits for its end.
      agent.inject(step.prompt({ tester }));
      const ok = await until(() => step.done({ daemon, roomId, worktrees, tester, since }), options.stepTimeoutMs ?? 600_000);
      say(ok ? '  done' : '  NOT DONE (timed out)');
      if (!ok) failed++;
      // A step can pass mid-turn (the file is written, the agent is still talking): let the turn finish, briefly.
      const cap = options.turnEndTimeoutMs ?? 120_000;
      if (!(await until(() => turnEnded, cap))) say(`  (the agent's turn was still running after ${Math.round(cap / 1000)}s; moving on)`);
      offTurn();
    }

    say('\nEvent log:');
    for (const e of daemon.store.events(roomId)) {
      const p = e.payload as Record<string, unknown>;
      const what = [p.action, p.agent ?? p.from, p.to, p.tool, p.outcome, p.rule_id].filter((x) => typeof x === 'string').join(' ');
      say(`  ${String(e.seq).padStart(4)} ${e.type.padEnd(12)} ${e.origin.padEnd(10)} ${terminalSafe(what, 120)}`);
    }
    // Turns, tokens and cost per agent, from the agents' own turn events. Subscription turns report no cost.
    say('\nTurns, tokens and reported cost:');
    for (const role of roles) {
      const agent = plan[role].agent;
      const turns = daemon.store.events(roomId).flatMap((e) => (e.type === 'agent' && e.payload.action === 'turn_completed' && e.payload.agent === agent ? [e.payload.usage] : []));
      const sum = (f: (u: NonNullable<(typeof turns)[number]>) => number) => turns.reduce((t, u) => t + (u ? f(u) : 0), 0);
      const cost = sum((u) => u.cost_usd);
      say(
        `  ${agent.padEnd(9)} ${String(turns.length).padStart(2)} turns  ${sum((u) => u.input)} in (${sum((u) => u.cached_input ?? 0)} cached) / ${sum((u) => u.output)} out  ${cost > 0 ? `$${cost.toFixed(4)}` : 'no cost reported'}`,
      );
    }
    if (options.dump) {
      fs.writeFileSync(options.dump, JSON.stringify(daemon.store.events(roomId), null, 2), { mode: 0o600 });
      say(`Events written to ${options.dump}`);
    }
    const chain = daemon.store.verifyChain();
    say(`\nHash chain: ${chain.ok ? 'verified' : 'BROKEN'}`);
    const before = daemon.store.snapshotProjections();
    daemon.store.rebuildProjections();
    const same = isDeepStrictEqual(before, daemon.store.snapshotProjections());
    say(`Projections rebuilt from the log: ${same ? 'identical' : 'DIFFERENT'}`);
    if (!chain.ok || !same) failed++;
    say(failed === 0 ? '\nDemo passed.' : `\nDemo finished with ${failed} problem(s).`);
    return failed === 0 ? 0 : 1;
  } catch (err) {
    failed++;
    say(`Demo stopped: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    for (const a of agents.reverse()) await a.stop().catch(() => undefined);
    // Running installs finish and record their events before the log closes (the daemon's ordered stop, below).
    await daemon.installs.drain();
    if (failed > 0) {
      // Keep everything for diagnosis: the folder (repo, worktrees, data) plus the transcript, log and events, scrubbed.
      try {
        fs.writeFileSync(path.join(base, 'events.json'), JSON.stringify(daemon.store.events(roomId), null, 2), { mode: 0o600 });
      } catch {
        // The store may be what failed; the rest is still worth keeping.
      }
      fs.writeFileSync(path.join(base, 'daemon-log.jsonl'), `${logLines.join('\n')}\n`, { mode: 0o600 });
      fs.writeFileSync(path.join(base, 'demo-output.txt'), scrubText(transcript.join('')).text, { mode: 0o600 });
    }
    await daemon.stop();
    if (failed > 0) say(`Kept for diagnosis: ${base} (demo-output.txt, daemon-log.jsonl, events.json, repo, data, data-worktrees)`);
    else if (!options.keep && !options.baseDir) fs.rmSync(base, { recursive: true, force: true });
    else say(`Kept: ${base}`);
    out.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const tester = (arg('--tester') ?? 'grok') as AcpVendor | 'codex';
  if (!['grok', 'gemini', 'agy', 'opencode', 'codex'].includes(tester)) {
    process.stderr.write('--tester must be grok, gemini, agy, opencode or codex\n');
    process.exit(2);
  }
  const dump = arg('--dump');
  const steps = arg('--steps')?.split(',').map(Number);
  if (steps && steps.some((n) => !Number.isInteger(n) || n < 1 || n > DEMO_STEPS.length)) {
    process.stderr.write(`--steps takes step numbers from 1 to ${DEMO_STEPS.length}, like 6 or 1,2\n`);
    process.exit(2);
  }
  const code = await runDemo({ input: process.stdin, output: process.stdout, tester, keep: process.argv.includes('--keep'), ...(dump ? { dump } : {}), ...(steps ? { steps } : {}) });
  // The approval prompt keeps reading stdin, which would hold the process open after the demo ends.
  process.exit(code);
}
