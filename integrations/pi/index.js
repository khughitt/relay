// The host extension selects its release, interpreter and policy file.
import { bind as bindHandlers } from './binding.js';
import { hookSettings, spawnHook } from '../forward/index.js';

export function bind(pi, options) {
  if (process.title !== 'pi' && process.title !== 'pi-rpc') return;
  const settings = hookSettings(options);
  bindHandlers(pi, { spawn: (event, payload) => spawnHook('pi', event, payload, settings) });
}
