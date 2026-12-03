// @ts-check
// The checkout's own runtime dependencies, checked before the contract probe loads anything that needs
// them. Node built-ins only: a missing package fails the whole module graph at load, before any
// preflight in it could run, so this module is loaded first and on its own.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

/**
 * The `dependencies` of the checkout's package.json that do not resolve from the checkout. Empty when it
 * is set up.
 * @param {string} checkout @returns {string[]}
 */
export function missingDependencies(checkout) {
  const manifest = join(checkout, 'package.json');
  const dependencies = Object.keys(JSON.parse(readFileSync(manifest, 'utf8')).dependencies ?? {});
  const require = createRequire(manifest);
  return dependencies.filter((name) => {
    try { require.resolve(`${name}/package.json`); return false; }
    catch { try { require.resolve(name); return false; } catch { return true; } }
  });
}
