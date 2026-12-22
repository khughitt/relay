// A stand-in for running an ELF-headed fake agy binary in contract tests, which the kernel cannot execute:
// `node marker-binary.mjs FILE ARGS...` reads FILE (the four ELF magic bytes, then a JSON line
// `{"marker": PATH, "version": "X.Y.Z"}`), appends one line naming ARGS to the marker file, and prints
// `agy X.Y.Z` for --version. A test "runs" a fake binary only through this program, so the marker file
// shows whether, and how often, that exact binary ran. `fakeBinary` writes one.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Writes an ELF-headed fake binary whose runs append to `marker`. @param {string} file @param {{marker: string, version?: string}} options */
export function fakeBinary(file, { marker, version = '1.6.1' }) {
  writeFileSync(file, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from(`${JSON.stringify({ marker, version })}\n`)]), { mode: 0o644 });
  return file;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, ...args] = process.argv.slice(2);
  const { marker, version } = JSON.parse(readFileSync(file).subarray(4).toString('utf8'));
  appendFileSync(marker, `${JSON.stringify(args)}\n`);
  if (args.includes('--version')) process.stdout.write(`agy ${version}\n`);
}
