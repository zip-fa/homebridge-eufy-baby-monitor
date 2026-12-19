import { defineConfig } from 'oxfmt';

// Formatting options ported from the cs2gold project (JS/JSON/Markdown subset).
export default defineConfig({
  printWidth: 100,
  tabWidth: 2,
  useTabs: false,
  semi: true,
  singleQuote: true,
  trailingComma: 'all',
  bracketSpacing: true,
  endOfLine: 'lf',
  sortPackageJson: false,
  sortImports: {
    groups: [
      'builtin',
      'external',
      'internal',
      'parent',
      'sibling',
      'index',
      'unknown',
    ],
    newlinesBetween: true,
  },
  overrides: [
    {
      files: ['*.js', '*.cjs', '*.mjs', '*.ts', '*.mts'],
      options: {
        printWidth: 80,
        tabWidth: 2,
        semi: true,
        singleQuote: true,
        trailingComma: 'all',
        bracketSpacing: true,
        arrowParens: 'always',
      },
    },
    {
      files: ['*.json', '*.jsonc'],
      options: { printWidth: 120, tabWidth: 2, trailingComma: 'none' },
    },
    {
      files: ['*.md', '*.markdown'],
      options: { tabWidth: 4, proseWrap: 'always' },
    },
  ],
  ignorePatterns: ['node_modules/**', 'package-lock.json', 'LICENSE'],
});
