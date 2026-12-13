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
 * The rules about `unknown` values crossing the JSON/SQLite boundaries are
 * warnings rather than errors. The store, the HTTP handlers and the OpenCode
 * adapters read those boundaries as `unknown` by design, and typing them
 * properly is a separate refactor (tracked in the "lint debt" issue). Everything
 * else has to pass, so CI can use lint as a gate.
 *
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
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unsafe-assignment': 'warn',
      '@typescript-eslint/no-unsafe-member-access': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      '@typescript-eslint/no-unsafe-call': 'warn',
      '@typescript-eslint/no-unsafe-return': 'warn',
      '@typescript-eslint/no-base-to-string': 'warn',
      '@typescript-eslint/restrict-template-expressions': 'warn',
      // Style, not correctness: `||` is used on purpose where an empty string or
      // a zero is a legitimate value. Rewriting those to `??` would change
      // behaviour, so they stay warnings until each site is reviewed.
      '@typescript-eslint/prefer-nullish-coalescing': 'warn',
      '@typescript-eslint/prefer-optional-chain': 'warn',
      '@typescript-eslint/require-await': 'warn',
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
  {
    // tests/** currently carries 746 unawaited promises. They are warnings so CI
    // can gate on everything else while that debt is paid down (issue #18); the
    // same rule is an error everywhere else.
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-floating-promises': 'warn',
    },
  },
);
