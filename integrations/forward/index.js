// Forwards a harness extension's events to `relay hook`: one ordered queue of short-lived hook
// processes, and an error log of its own.
export { createQueue } from './queue.js';
export { spawnHook, hookSettings } from './hook.js';
export { logError } from './log.js';
export { createEventGuard } from './event-guard.js';
