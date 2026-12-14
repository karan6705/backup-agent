// docs/ARCHITECTURE.md rule 7: no shell strings, ever. Shared by the workspace config and
// packages/engine's own config.

const childProcessBan = ['child_process', 'node:child_process'].map((name) => ({
  name,
  importNames: ['exec', 'execSync'],
  message: 'Rule 7: use execFile/spawn with an argument array, never a shell string.',
}));

// cross-spawn runs npm .cmd shims through cmd.exe on Windows (with escaped
// argv). That is the one implicit shell we accept, and only in the engine's
// launcher, where every argv is checked first.
const crossSpawnBan = {
  name: 'cross-spawn',
  message: 'Rule 7: only packages/engine/src/engine-spawn.ts may use cross-spawn; call spawnEngine instead.',
};

const noShellSyntax = [
  'error',
  {
    selector: "Property[key.name='shell'][value.value=true]",
    message: 'Rule 7: shell: true is not allowed.',
  },
  {
    selector: "MemberExpression[object.name=/^(child_process|cp|childProcess)$/][property.name=/^(exec|execSync)$/]",
    message: 'Rule 7: use execFile/spawn with an argument array, never a shell string.',
  },
];

/** Rules for every TypeScript file. */
export const noShellRules = {
  'no-restricted-imports': ['error', { paths: [...childProcessBan, crossSpawnBan] }],
  'no-restricted-syntax': noShellSyntax,
};

/** The same rules for the single file allowed to import cross-spawn. */
export const launcherRules = {
  'no-restricted-imports': ['error', { paths: childProcessBan }],
  'no-restricted-syntax': noShellSyntax,
};
