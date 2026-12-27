/**
 * Declared facts the fleet tools share (backlog assess-1112-c5-declared-facts-drift).
 *
 * The archetype list was typed in both `check-fleet.mjs` and `register-repo.mjs`, and the monitor
 * classes in `monitor-class.mjs` and `register-repo.mjs`: a class added in one place made the registry
 * checker accept what the registration tool refused. Each fact now has one home, here or in
 * `monitor-class.mjs`, and every consumer imports it.
 */
export const ARCHETYPES = Object.freeze([
  'react-spa-plus-api',
  'vite-spa',
  'fullstack',
  'python-flask',
  'static-no-npm',
  'static-make-python-esbuild',
  // A static site built by a node script into dist/ (no SPA, no framework bundle): heuristics.4thcltr.com.
  'static-node-build',
  'org-shared-ci',
  'tool',
])
