// @ts-check
// Addressed notice delivery on the hook path: the route table that says where a notice may be presented, the route an
// event offers, and the mid-turn presentation dispatch makes itself. Every relay hook loads this, so the presentation
// loads its own modules only when a routed event asks for it (tests/startup.test.js).
export { NOTICE_ROUTES, noticeRoute, routeName, routeDisposition } from './routes.js';
export { presenterRoute } from './presenter.js';
/** @param {Parameters<typeof import('./mid-turn.js').presentMidTurn>} args */
export const presentMidTurn = async (...args) => (await import('./mid-turn.js')).presentMidTurn(...args);
