// Shared lint config for the workspace. packages/engine keeps the upstream
// config it was forked with.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

// CLAUDE.md rule 7: no shell strings, ever. Processes are started with
// execFile/spawn and an argument array, never through a shell.
const noShell = {
  'no-restricted-imports': [
    'error',
    {
      paths: ['child_process', 'node:child_process'].map((name) => ({
        name,
        importNames: ['exec', 'execSync'],
        message: 'Rule 7: use execFile/spawn with an argument array, never a shell string.',
      })),
    },
  ],
  'no-restricted-syntax': [
    'error',
    {
      selector: "Property[key.name='shell'][value.value=true]",
      message: 'Rule 7: shell: true is not allowed.',
    },
    {
      selector: "MemberExpression[object.name=/^(child_process|cp|childProcess)$/][property.name=/^(exec|execSync)$/]",
      message: 'Rule 7: use execFile/spawn with an argument array, never a shell string.',
    },
  ],
};

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      ...noShell,
    },
  },
  {
    ignores: ['**/dist/', '**/node_modules/', 'reference/', 'packages/engine/', 'tools/compat-sweep/'],
  },
);
