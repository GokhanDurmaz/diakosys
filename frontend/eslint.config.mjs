// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import react from 'eslint-plugin-react';
import reactDom from 'eslint-plugin-react-dom';

/**
 * Static analysis for the React frontend.
 *
 * `src` is linted with type information, so rules that need it (floating
 * promises, values used before they are narrowed) apply. The Playwright specs
 * in `e2e` are run by Playwright's own transpiler and are not part of
 * tsconfig.json, so they are linted without type information.
 */
export default tseslint.config(
  {
    ignores: [
      'dist/',
      'node_modules/',
      'test-results/',
      '.vite/',
      '**/*.bak',
      '**/*.bak.*',
    ],
  },
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
      react.configs.flat.recommended,
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // API responses and query parameters arrive as `unknown`; the app narrows
      // them in the api layer. A warning keeps the sites visible without failing
      // the build for a shape the JSON contract cannot express.
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unsafe-assignment': 'warn',
      '@typescript-eslint/no-unsafe-member-access': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      '@typescript-eslint/no-unsafe-call': 'warn',
      '@typescript-eslint/no-unsafe-return': 'warn',
      // Closed (issue #18 stage 1): payload text goes through `textOr`, and the
      // query-parameter type only accepts primitives, so no template literal can
      // stringify an object into `[object Object]`.
      '@typescript-eslint/no-base-to-string': 'error',
      '@typescript-eslint/restrict-template-expressions': 'error',
      // Style, not correctness: `||` is deliberate where an empty string or a
      // zero is a legitimate fallback. Rewriting to `??` would change behaviour.
      '@typescript-eslint/prefer-nullish-coalescing': 'error',
      // Closed (issue #18 stage 3): no `a && a.b` chain is left in src/.
      '@typescript-eslint/prefer-optional-chain': 'error',
      // Closed (issue #18 stage 5): async functions either await or return a
      // promise; pure helpers are synchronous. No async-without-await remains.
      '@typescript-eslint/require-await': 'error',
      // A leading underscore marks a deliberately unused parameter or binding.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'react/jsx-uses-react': 'off', // React 18 + react-jsx: no React import needed
      'react/react-in-jsx-scope': 'off',
      // Components are typed with React's own HTML attribute types, so the
      // prop-types rule only produces false positives here.
      'react/prop-types': 'off',
    },
  },
  {
    files: ['e2e/**/*.ts', 'vite.config.ts', 'tailwind.config.js', 'postcss.config.js'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        URL: 'readonly',
      },
    },
  },
);
