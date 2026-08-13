/**
 * Two test projects, because the suite proves two different kinds of claim.
 *
 * - `node`   — the pure model: processors, commands, manifest, budgets. No DOM
 *              exists here on purpose, which is what keeps `src/core` honest
 *              about running inside a Web Worker.
 * - `dom`    — the keyboard and focus contracts of TARGET.md outcome 2, which
 *              cannot be asserted without a document: focus containment, roving
 *              tabindex, Escape, focus restore. jsdom, one setup file.
 *
 * The projects are declared inline rather than by extending `vite.config.ts`:
 * Vite merges arrays by concatenation, so an extended `test.include` would leak
 * the node globs into the DOM project and run every node test twice under jsdom.
 */
import react from '@vitejs/plugin-react';
import { defineWorkspace } from 'vitest/config';

export default defineWorkspace([
  {
    test: {
      name: 'node',
      environment: 'node',
      include: ['test/*.test.{ts,mjs}'],
      // `budgets.test.ts` times a 4096² run against TARGET.md's 50 ms
      // longest-task limit. Test files that run *beside* it compete for the
      // same cores and inflate that number by 2–3× — a measurement artefact
      // that would read as a product regression. One fork, in order.
      poolOptions: { forks: { singleFork: true } },
    },
  },
  {
    plugins: [react()],
    test: {
      name: 'dom',
      environment: 'jsdom',
      include: ['test/dom/**/*.test.tsx'],
      setupFiles: ['./test/support/setup.ts'],
      restoreMocks: true,
      // One jsdom process for the whole DOM suite: three of them in parallel
      // is the other half of the contention the budget run has to survive.
      poolOptions: { forks: { singleFork: true } },
    },
  },
]);
