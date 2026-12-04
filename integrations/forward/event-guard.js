export function createEventGuard(harness, report) {
  return function guarded(event, fn) {
    try { return fn(); }
    catch {
      try { Promise.resolve(report(`relay: ${harness} ${event} INVALID_INPUT`)).catch(() => {}); }
      catch { /* The host dispatcher must survive a broken reporter. */ }
    }
  };
}
