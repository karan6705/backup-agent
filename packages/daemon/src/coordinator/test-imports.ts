/**
 * Following a test file's local imports (M8), so the helpers a test relies on
 * are judged as strictly as the test itself. JavaScript and TypeScript only:
 * `import ... from`, `export ... from`, bare `import '...'`, `import()` and
 * `require()` with a relative specifier ('./', '../'). Package imports are
 * not followed (they come from the lockfile). Resolution stays inside the
 * repository: a specifier that climbs out of it is ignored.
 *
 * The text is agent-written, so the patterns run on RE2 (linear time).
 */

import * as path from 'node:path';
import RE2 from 're2';

/** Files whose imports are followed. */
export const SCRIPT_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx'];
const RESOLVE_EXTENSIONS = [...SCRIPT_EXTENSIONS, '.json'];
/** TypeScript projects import `./x.js` for `./x.ts`. */
const TS_FOR_JS: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

const PATTERNS = [
  new RE2(String.raw`(?:^|[\s;}])(?:import|export)\s[^'";]*?\sfrom\s*['"]([^'"\n]{1,512})['"]`, 'gm'),
  new RE2(String.raw`(?:^|[\s;}])import\s*['"]([^'"\n]{1,512})['"]`, 'gm'),
  new RE2(String.raw`(?:\bimport|\brequire)\s*\(\s*['"]([^'"\n]{1,512})['"]\s*\)`, 'g'),
];

/** Whether a repository path is a script whose imports are followed. */
export function isScript(file: string): boolean {
  return SCRIPT_EXTENSIONS.includes(path.posix.extname(file).toLowerCase());
}

/** The relative specifiers a file imports, in order, without repeats. */
export function relativeSpecifiers(text: string): string[] {
  const out = new Set<string>();
  for (const re of PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const spec = m[1]!;
      if (spec.startsWith('./') || spec.startsWith('../')) out.add(spec.split(/[?#]/)[0]!);
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return [...out];
}

/**
 * The repository path a specifier in `from` points to, if that file exists
 * (`exists` answers for repository paths), trying the extensions and index
 * files Node and TypeScript would. Undefined when it leaves the repository.
 */
export function resolveSpecifier(from: string, spec: string, exists: (p: string) => boolean): string | undefined {
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  if (target === '..' || target.startsWith('../') || path.posix.isAbsolute(target)) return undefined;
  const ext = path.posix.extname(target);
  const stem = ext ? target.slice(0, -ext.length) : target;
  const candidates = [
    target,
    ...RESOLVE_EXTENSIONS.map((e) => `${target}${e}`),
    ...(TS_FOR_JS[ext] ?? []).map((e) => `${stem}${e}`),
    ...RESOLVE_EXTENSIONS.map((e) => `${target}/index${e}`),
  ];
  return candidates.find((c) => c !== '.' && exists(c));
}
