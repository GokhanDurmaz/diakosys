// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Static analysis for the orchestrator: the backend, its scripts and its tests.
 *
 * The rule set is ESLint's recommended set plus the typescript-eslint
 * recommended and stylistic sets, run with type information from tsconfig.json.
 * That is what catches the classes of defect `tsc` cannot see on its own: a
 * promise whose result is thrown away, a value awaited that is not a promise,
 * a promise handed to something that calls it synchronously, dead code after a
 * `return`.
 *
 * The rules about `unknown` values crossing the JSON/SQLite boundaries are now
 * errors. Issue #18 stages 6-8 removed every `any` and every unsafe read in the
 * backend, its scripts and its tests, so these rules gate CI like the rest.
 * The frontend has its own config (frontend/eslint.config.mjs); it is ignored
 * here so one `npm run lint` does not lint the same files twice.
 */
export default tseslint.config(
  {
    ignores: [
      'dist/',
      'node_modules/',
      'frontend/',
      'docs/',
      // Scratch files and pre-merge copies of source files: they are neither
      // built nor executed, so linting them only adds noise.
      '**/*.bak',
      '**/*.bak.*',
      '**/*.backup',
      '**/*.backup-*',
      '**/*.corrupt*',
      // Untracked scratch copies from earlier incident recovery: nothing imports them and
      // they are not part of the build, so linting them only creates a local
      // difference from what CI sees.
      'src/stages-cleaned.ts',
      'src/events_restored.ts',
      '**/.DS_Store',
    ],
  },
  {
    files: ['**/*.ts'],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // A leading underscore marks a deliberately unused parameter or binding
      // (interface implementations, destructured-but-ignored values).
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // Closed (issue #18 stage 8): `src/`, `scripts/` and `tests/` read the JSON
      // and SQLite boundaries through validated narrowing helpers instead of
      // `any`, so these rules have no findings left and now gate CI.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      // Closed: every stringification now has a type that proves it is readable
      // (issue #18 stage 1). SQLite rows are typed as SqlRow and query
      // parameters are validated before they reach String().
      '@typescript-eslint/no-base-to-string': 'error',
      '@typescript-eslint/restrict-template-expressions': 'error',
      // Style, not correctness: `||` is used on purpose where an empty string or
      // a zero is a legitimate value. Rewriting those to `??` would change
      // behaviour, so they stay warnings until each site is reviewed.
      '@typescript-eslint/prefer-nullish-coalescing': 'error',
      // Closed (issue #18 stage 3): every `a !== undefined && a.b` chain is now
      // written as `a?.b`, so the rule has no exceptions left.
      '@typescript-eslint/prefer-optional-chain': 'error',
      // Closed (issue #18 stage 5): async functions either await, return a
      // promise, or were made synchronous with explicit Promise.resolve/reject.
      // Every async without an await is fixed rather than suppressed.
      '@typescript-eslint/require-await': 'error',
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    extends: [js.configs.recommended],
    languageOptions: {
      // These are Node scripts run with `node`, not browser files.
      globals: {
        console: 'readonly',
        process: 'readonly',
        URL: 'readonly',
        module: 'readonly',
        require: 'readonly',
      },
    },
  },
  // Closed (issue #18 stage 2): every node:test registration in tests/ is now
  // written as `void test(...)`, so `no-floating-promises` has no exceptions
  // left and stays an error everywhere.
);
