/**
 * Shell command classification, for the policy engine only. Nothing here
 * ever runs a command; the tokenizer exists to decide how risky a command
 * string is, and it errs toward "not simple".
 *
 * Only a single simple command can be auto-allowed: one command, plain words,
 * no `;`, `&&`, `||`, `|`, `&`, `$(...)`, backticks, `$VAR`, redirection,
 * globs, `~`, leading `VAR=value` assignments, or `git -c`-style overrides.
 * Anything else is at least an ask. Pipe-to-shell, privilege escalation and a
 * recursive rm outside the worktree are flagged as dangerous, and so is any
 * command the tokenizer cannot read.
 */

import * as path from 'node:path';

export interface CommandLists {
  readOnly: string[][];
  testRunners: string[][];
  packageInstallers: string[][];
  network: string[][];
  push: string[][];
  secrets: string[][];
  shells: string[];
  privilege: string[];
}

export type CommandFlag =
  | 'unparseable'
  | 'compound'
  | 'pipe'
  | 'redirection'
  | 'substitution'
  | 'variable'
  | 'glob'
  | 'tilde'
  | 'env_assignment'
  | 'git_override'
  | 'path_outside'
  | 'symlink'
  | 'pipe_to_shell'
  | 'privilege'
  | 'rm_outside_worktree';

export const DANGEROUS_FLAGS: readonly CommandFlag[] = ['unparseable', 'pipe_to_shell', 'privilege', 'rm_outside_worktree'];

export type CommandKind =
  | 'read_only'
  | 'test_runner'
  | 'package_install'
  | 'network'
  | 'push'
  | 'secret'
  | 'other';

export interface CommandAnalysis {
  /** One plain command whose argv is exactly what would run. */
  simple: boolean;
  /** The argv when `simple`. */
  argv?: string[];
  /** Best-effort words of every command in the line, for classification. */
  commands: string[][];
  flags: Set<CommandFlag>;
  /** The most significant kind among the commands, from the policy's lists. */
  kind: CommandKind;
}

interface Word {
  text: string;
  flags: Set<CommandFlag>;
}
type Token = { word: Word } | { op: string };

const OPERATORS = ['&&', '||', '|&', ';;', '>>', '<<', '&>', '>&', '<>', ';', '|', '&', '<', '>', '(', ')', '\n'];
const SEPARATORS = new Set(['&&', '||', ';', ';;', '&', '\n', '(', ')']);
const PIPES = new Set(['|', '|&']);
const GLOB_CHARS = new Set(['*', '?', '[', ']', '{', '}']);
const MAX_NESTING = 3;

/**
 * Split a command line into words and operators the way a POSIX shell would
 * for the purpose of spotting structure. Returns undefined for anything it
 * cannot read with confidence: an unterminated quote, a control character,
 * or a non-ASCII space.
 */
export function tokenize(line: string): Token[] | undefined {
  const tokens: Token[] = [];
  let word: Word | undefined;
  const flag = (f: CommandFlag) => (word ??= { text: '', flags: new Set() }).flags.add(f);
  const push = (ch: string) => {
    word ??= { text: '', flags: new Set() };
    word.text += ch;
  };
  const end = () => {
    if (word) tokens.push({ word });
    word = undefined;
  };

  for (let i = 0; i < line.length; ) {
    const ch = line[i]!;
    const cp = ch.codePointAt(0)!;
    if ((cp < 0x20 && ch !== '\n' && ch !== '\t') || cp === 0x7f) return undefined;
    if (cp > 0x7f && /\s/u.test(ch)) return undefined;
    if (ch === ' ' || ch === '\t') {
      end();
      i++;
      continue;
    }
    if (line.startsWith('<(', i) || line.startsWith('>(', i)) {
      // Process substitution: the output of another command, read as a file.
      const close = line.indexOf(')', i);
      if (close < 0) return undefined;
      flag('substitution');
      push(line.slice(i, close + 1));
      i = close + 1;
      continue;
    }
    const op = OPERATORS.find((o) => line.startsWith(o, i));
    if (op) {
      // A digit right before a redirection is a file descriptor: `2>`.
      if ((op[0] === '>' || op[0] === '<') && word && /^\d+$/.test(word.text)) word = undefined;
      end();
      tokens.push({ op });
      i += op.length;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= line.length) return undefined;
      push(line[i + 1]!);
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = line.indexOf("'", i + 1);
      if (close < 0) return undefined;
      push('');
      word!.text += line.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      push('');
      let j = i + 1;
      for (; j < line.length && line[j] !== '"'; j++) {
        const c = line[j]!;
        if (c === '\\' && j + 1 < line.length && '"\\$`\n'.includes(line[j + 1]!)) {
          word!.text += line[++j];
        } else {
          if (c === '$') flag(line[j + 1] === '(' ? 'substitution' : 'variable');
          if (c === '`') flag('substitution');
          word!.text += c;
        }
      }
      if (j >= line.length) return undefined;
      i = j + 1;
      continue;
    }
    if (ch === '`') {
      flag('substitution');
      const close = line.indexOf('`', i + 1);
      if (close < 0) return undefined;
      push(line.slice(i, close + 1));
      i = close + 1;
      continue;
    }
    if (ch === '$') flag(line[i + 1] === '(' || line[i + 1] === '{' ? 'substitution' : 'variable');
    if (GLOB_CHARS.has(ch)) flag('glob');
    if (ch === '~' && !word) flag('tilde');
    push(ch);
    i++;
  }
  end();
  return tokens;
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const commandName = (word: string) => path.basename(word.replace(/\\/g, '/')).toLowerCase();

/** git options that change which repository, config or program git uses. */
const GIT_OVERRIDES = /^(-c|-C|--config-env(=.*)?|--git-dir(=.*)?|--work-tree(=.*)?|--exec-path(=.*)?|--namespace(=.*)?|--super-prefix(=.*)?)$/;
/** Options of read-only commands that write files or run programs. */
const WRITING_OPTIONS = /^--(output|ext-diff|textconv|exec|upload-pack|receive-pack)(=.*)?$/;

const startsWith = (argv: string[], prefix: string[]) =>
  prefix.length <= argv.length && prefix.every((p, i) => (i === 0 ? commandName(argv[0]!) === p : argv[i] === p));
const inList = (argv: string[], list: string[][]) => list.some((prefix) => startsWith(argv, prefix));

/** The command's words without leading `VAR=value` assignments or privilege wrappers, noting both. */
function unwrap(words: string[], lists: CommandLists, flags: Set<CommandFlag>): string[] {
  let i = 0;
  for (;;) {
    while (i < words.length && ENV_ASSIGNMENT.test(words[i]!)) {
      flags.add('env_assignment');
      i++;
    }
    if (i < words.length && lists.privilege.includes(commandName(words[i]!))) {
      flags.add('privilege');
      i++;
      while (i < words.length && words[i]!.startsWith('-')) i++;
      continue;
    }
    if (i < words.length && ['env', 'command', 'exec', 'nohup', 'time', 'xargs'].includes(commandName(words[i]!)) && i + 1 < words.length) {
      // A wrapper that runs the next word as a command: classify what it runs.
      if (commandName(words[i]!) !== 'env' || ENV_ASSIGNMENT.test(words[i + 1]!) || !words[i + 1]!.startsWith('-')) {
        i++;
        while (i < words.length && words[i]!.startsWith('-')) i++;
        continue;
      }
    }
    return words.slice(i);
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const KIND_RANK: Record<CommandKind, number> = {
  read_only: 0,
  test_runner: 1,
  other: 2,
  network: 3,
  package_install: 4,
  secret: 5,
  push: 6,
};

/**
 * Classify a command line or argv. `worktree` and `cwd` are real paths; any
 * path argument that resolves outside the worktree is flagged.
 */
export function analyzeCommand(
  command: string | readonly string[],
  lists: CommandLists,
  where: { worktree: string; cwd: string },
  depth = 0,
): CommandAnalysis {
  const flags = new Set<CommandFlag>();
  const unreadable = (): CommandAnalysis => ({ simple: false, commands: [], flags: new Set(['unparseable']), kind: 'other' });
  if (depth > MAX_NESTING) return unreadable();

  let segments: Word[][];
  if (typeof command === 'string') {
    const tokens = tokenize(command);
    if (!tokens) return unreadable();
    segments = [[]];
    const pipedSegments = new Set<number>();
    for (const t of tokens) {
      if ('word' in t) {
        segments.at(-1)!.push(t.word);
        continue;
      }
      if (PIPES.has(t.op)) {
        flags.add('pipe');
        segments.push([]);
        pipedSegments.add(segments.length - 1);
        continue;
      }
      if (SEPARATORS.has(t.op)) {
        flags.add('compound');
        segments.push([]);
        continue;
      }
      flags.add('redirection');
    }
    segments = segments.filter((s, i) => s.length > 0 || pipedSegments.has(i));
    for (const [i, seg] of segments.entries()) {
      for (const w of seg) for (const f of w.flags) flags.add(f);
      if (pipedSegments.has(i) && seg.length === 0) flags.add('unparseable');
    }
    // A shell (or interpreter) reading a pipe, or one handed a substitution, runs whatever arrives.
    segments.forEach((seg, i) => {
      const words = unwrap(seg.map((w) => w.text), lists, flags);
      const name = words[0] ? commandName(words[0]) : '';
      if (lists.shells.includes(name) && (pipedSegments.has(i) || seg.some((w) => w.flags.has('substitution')))) {
        flags.add('pipe_to_shell');
      }
    });
  } else {
    if (command.length === 0) return unreadable();
    segments = [command.map((text) => ({ text, flags: new Set<CommandFlag>() }))];
  }
  if (segments.length === 0) return unreadable();

  const commands: string[][] = [];
  let kind: CommandKind = 'read_only';
  for (const seg of segments) {
    const words = unwrap(
      seg.map((w) => w.text),
      lists,
      flags,
    );
    if (words.length === 0) {
      flags.add('unparseable');
      continue;
    }
    commands.push(words);
    const name = commandName(words[0]!);

    // `bash -c '<script>'` and friends: classify the script itself.
    const dashC = words.findIndex((w, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(w));
    if (lists.shells.includes(name) && dashC > 0 && words[dashC + 1] !== undefined) {
      const inner = analyzeCommand(words[dashC + 1]!, lists, where, depth + 1);
      for (const f of inner.flags) flags.add(f);
      flags.add('compound');
      commands.push(...inner.commands);
      if (KIND_RANK[inner.kind] > KIND_RANK[kind]) kind = inner.kind;
      continue;
    }

    if (name === 'git' && words.slice(1).some((w) => GIT_OVERRIDES.test(w))) flags.add('git_override');
    if (words.some((w) => WRITING_OPTIONS.test(w))) flags.add('git_override');
    if (name === 'ln' && words.some((w) => /^-[a-zA-Z]*s/.test(w) || w === '--symbolic')) flags.add('symlink');

    for (const arg of words.slice(1)) {
      const value = arg.startsWith('-') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
      if (value.startsWith('-')) continue;
      if (value.startsWith('~') || (value.includes('/') && !isInside(path.resolve(where.cwd, value), where.worktree))) {
        flags.add('path_outside');
      }
    }

    if (name === 'rm' && words.slice(1).some((w) => /^-[a-zA-Z]*[rR]/.test(w) || w === '--recursive')) {
      const targets = words.slice(1).filter((w) => !w.startsWith('-'));
      const escapes = (t: string) =>
        t.startsWith('~') || /[*?$`]/.test(t) || !isInside(path.resolve(where.cwd, t), where.worktree) || path.resolve(where.cwd, t) === where.worktree;
      const anyUnknown = seg.some((w) => w.flags.has('variable') || w.flags.has('substitution') || w.flags.has('glob') || w.flags.has('tilde'));
      if (targets.length === 0 || anyUnknown || targets.some(escapes)) flags.add('rm_outside_worktree');
    }

    const k: CommandKind = inList(words, lists.push)
      ? 'push'
      : inList(words, lists.secrets)
        ? 'secret'
        : inList(words, lists.packageInstallers)
          ? 'package_install'
          : inList(words, lists.network)
            ? 'network'
            : inList(words, lists.testRunners)
              ? 'test_runner'
              : inList(words, lists.readOnly)
                ? 'read_only'
                : 'other';
    // File readers count as read-only only with options that just change the output (built in, whatever the rules file says).
    const kk: CommandKind = k === 'read_only' && FILE_READERS[name] && !fileReaderOptionsOk(name, words) ? 'other' : k;
    if (KIND_RANK[kk] > KIND_RANK[kind]) kind = kk;
  }
  if (commands.length === 0) flags.add('unparseable');

  // Any flag but `symlink` (which `ln -s` alone sets) means more than one plain command.
  const simple = segments.length === 1 && commands.length === 1 && [...flags].every((f) => f === 'symlink');
  return { simple, ...(simple ? { argv: commands[0]! } : {}), commands, flags, kind };
}

/**
 * cat, head, tail and wc: the options that only change what is printed
 * (BSD and GNU spellings). Anything else (tail -f/-F/--follow, which keep
 * reading; wc --files0-from, which reads file names from another file; any
 * option we do not list) makes the command ask.
 */
const COUNT = /^[+-]?\d{1,12}[kKmMbB]?$/;
const FILE_READERS: Record<string, { short: string; shortWithValue: string; long: string[]; longWithValue: string[]; numeric: boolean }> = {
  cat: { short: 'benstuvAET', shortWithValue: '', long: ['--number', '--number-nonblank', '--squeeze-blank', '--show-all', '--show-ends', '--show-tabs', '--show-nonprinting'], longWithValue: [], numeric: false },
  head: { short: 'qv', shortWithValue: 'nc', long: ['--quiet', '--silent', '--verbose'], longWithValue: ['--lines', '--bytes'], numeric: true },
  tail: { short: 'qvr', shortWithValue: 'nc', long: ['--quiet', '--silent', '--verbose'], longWithValue: ['--lines', '--bytes'], numeric: true },
  wc: { short: 'lwcmL', shortWithValue: '', long: ['--lines', '--words', '--bytes', '--chars', '--max-line-length'], longWithValue: [], numeric: false },
};

export function fileReaderOptionsOk(name: string, words: string[]): boolean {
  const spec = FILE_READERS[name];
  if (!spec) return true;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === '--') return true;
    if (!w.startsWith('-') || w === '-') continue;
    if (w.startsWith('--')) {
      const [opt, value] = w.includes('=') ? [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)] : [w, undefined];
      if (spec.long.includes(opt!) && value === undefined) continue;
      if (spec.longWithValue.includes(opt!)) {
        const v = value ?? words[++i];
        if (v !== undefined && COUNT.test(v)) continue;
      }
      return false;
    }
    if (spec.numeric && /^-\d{1,12}$/.test(w)) continue; // head -20
    // A cluster like -nv or -n20: letters from the list, a value option last with its count attached or next.
    const letters = w.slice(1);
    let ok = true;
    for (let j = 0; j < letters.length; j++) {
      const c = letters[j]!;
      if (spec.short.includes(c)) continue;
      if (spec.shortWithValue.includes(c)) {
        const rest = letters.slice(j + 1);
        const v = rest !== '' ? rest : words[++i];
        ok = v !== undefined && COUNT.test(v);
        break;
      }
      ok = false;
      break;
    }
    if (!ok) return false;
  }
  return true;
}
