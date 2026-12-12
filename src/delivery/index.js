// @ts-check
// Addressed notice delivery on the hook path: the route table that says where a notice may be presented, and the
// dispatch gate that decides whether an optional presenter launches. Loaded by every relay hook, so it never loads the
// service modules itself.
export { NOTICE_ROUTES, noticeRoute, routeName, routeDisposition } from './routes.js';
export { LOOKUP_MS, presenterRoute, lookupPending, admitPresenter } from './presenter.js';
