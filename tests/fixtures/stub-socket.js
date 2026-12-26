import net from 'node:net';
import { join } from 'node:path';
import { tempState } from './relay-state.js';
// A service that answers from a script, for replies a real one cannot be made to send. Each request
// line gets what respond(request) returns: a reply object (sent with the request's reqId), a raw
// string (sent as it is), or null to stay silent. `connections` holds one row per accepted
// connection; its `ended` turns true once that connection is gone from both sides. close() drops
// every connection and stops listening, and may be called from respond. With `keepsOpen` the stub never
// ends its own side, as relay serve does, when the client ends its side: it writes a blank line instead,
// which fails and ends the connection only if the client has closed for good.
export async function stubSocket(t, respond, { keepsOpen = false } = {}) {
  const { stateDir } = await tempState(t), requests = [], connections = [], sockets = new Set();
  const server = net.createServer({ allowHalfOpen: keepsOpen }, (socket) => {
    const row = { ended: false };
    connections.push(row); sockets.add(socket);
    socket.on('error', () => {}); // always followed by close
    socket.once('close', () => { row.ended = true; sockets.delete(socket); });
    if (keepsOpen) socket.once('end', () => socket.write('\n'));
    let buffer = '';
    socket.setEncoding('utf8').on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const request = JSON.parse(line);
        requests.push(request);
        const reply = respond(request);
        if (reply === null || socket.destroyed) continue;
        socket.write(typeof reply === 'string' ? reply : `${JSON.stringify({ reqId: request.reqId, ...reply })}\n`);
      }
    });
  });
  const listening = new Promise((resolve, reject) => { server.once('error', reject); server.listen(join(stateDir, 'serve.sock'), resolve); });
  let closed;
  const close = () => closed ??= new Promise((resolve) => {
    server.close(() => resolve());
    for (const socket of sockets) socket.destroy();
  });
  t.after(close);
  await listening;
  return { env: { RELAY_STATE_DIR: stateDir }, requests, connections, close };
}
