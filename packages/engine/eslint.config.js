import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import { launcherRules, noShellRules } from '../../eslint.security.js';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    files: ['src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-console': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
      ...noShellRules,
    },
  },
  {
    // The engine's process launcher: the only file that may use cross-spawn.
    files: ['src/engine-spawn.ts'],
    rules: launcherRules,
  },
  {
    ignores: ['dist/', 'node_modules/', '*.config.*', 'scripts/'],
  },
);
