// A stand-in for the phone's HTTP adapter, started by probe.mjs: a loopback HTTP server that serves a point read,
// an answer and a defer of a question over one persistent connection to relay serve, through the package's
// public client as an adapter outside this repository would. RELAY_STATE_DIR names the service. It prints the
// port it chose once it serves. It does the hop's work and no more: no request guard and no static client.
import http from 'node:http';
import { connectInbox, replyMessage } from 'relay/inbox-client';

const BODY_LIMIT = 64 * 1024; // built-in HTTP's
const inbox = await connectInbox();

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
// A refusal carries an entry key and any other failure is a fault (docs/questions.md, "Public inbox protocol").
function relayed(res, { ok, entry, error }) {
  if (ok) return send(res, 200, { entry });
  if (entry === undefined) return send(res, 500, { error });
  return send(res, error.code === 'NOT_FOUND' ? 404 : 409, { error, entry });
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new Error('body over 64 KiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function route(req, res) {
  const [, id, operation] = /^\/v1\/inbox\/([^/]+)(?:\/(answer|defer))?$/.exec(req.url) ?? [];
  if (!id || req.method !== (operation ? 'POST' : 'GET')) return send(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } });
  const body = operation && await readBody(req);
  const found = await inbox.get(id);
  if (!operation || !found.ok) return relayed(res, found);
  // The request came over loopback, so its surface is the desktop, as built-in HTTP finds for its own.
  return relayed(res, await inbox[operation](replyMessage(found.entry, operation, 'desktop', body)));
}

const server = http.createServer((req, res) => {
  route(req, res).catch((error) => send(res, 500, { error: { code: 'INTERNAL', message: String(error) } }));
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`));
