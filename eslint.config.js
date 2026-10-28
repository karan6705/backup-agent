// Shared lint config for the workspace. packages/engine has its own config,
// with the same rule-7 rules from eslint.security.js.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import { noShellRules } from './eslint.security.js';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      ...noShellRules,
    },
  },
  {
    ignores: ['**/dist/', '**/node_modules/', 'reference/', 'packages/engine/', 'tools/compat-sweep/'],
  },
);
