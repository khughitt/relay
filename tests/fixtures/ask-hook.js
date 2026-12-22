import { paths } from '../../src/index.js';
// relay ask without the CLI wiring (Task 12 adds it): argv EVENT [--handback]; stdin is the
// native payload; RELAY_STATE_DIR names the service.
import { runAsk } from '../../src/routes/ask.js';
import { connectSocket } from '../../src/serve/client.js';
import { servePaths } from '../../src/serve/socket-path.js';
const [nativeEvent, flag] = process.argv.slice(2);
const r = await runAsk({ nativeEvent, handback: flag === '--handback', stdin: process.stdin, connect: connectSocket, socketPath: servePaths(paths().stateDir).socketPath });
process.stdout.write(r.stdout); process.stderr.write(r.stderr);
process.exitCode = r.exitCode;
