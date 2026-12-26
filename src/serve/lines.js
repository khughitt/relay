// @ts-check
// Newline-delimited JSON framing. Requests are capped; only private service replies may be unbounded.
export const LINE_LIMIT = 1024 * 1024;
// A reply copies its question's from and context, so it can outgrow the ask line that carried them.
export const REPLY_LINE_LIMIT = LINE_LIMIT + 128 * 1024;
/** Closes the socket at a line over the limit, or at a complete line, blank or not, that `admits` refuses.
 * @param {import("node:net").Socket} socket @param {(line: string) => void} onLine @param {number} limit
 * @param {(line: string, bytes: number) => boolean} [admits] */
export function lineReader(socket, onLine, limit, admits = () => true) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i !== -1; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i), bytes = Buffer.byteLength(line);
      if (bytes > limit || !admits(line, bytes)) { socket.destroy(); return; }
      buffer = buffer.slice(i + 1);
      if (line.trim()) onLine(line);
      if (socket.destroyed) return;
    }
    if (Buffer.byteLength(buffer) > limit) socket.destroy();
  });
}
/** @param {string} line */
function isReplyRequest(line) {
  try { return ['answer', 'defer'].includes(JSON.parse(line)?.op); } catch { return false; }
}
/** Reads the service's request lines. A line's operation is known only once the line is complete, so an
 * unfinished one may grow to the reply cap; a complete one over LINE_LIMIT must be an answer or defer request.
 * @param {import("node:net").Socket} socket @param {(line: string) => void} onLine */
export function requestLineReader(socket, onLine) {
  lineReader(socket, onLine, REPLY_LINE_LIMIT, (line, bytes) => bytes <= LINE_LIMIT || isReplyRequest(line));
}
