// @ts-check
// How the hop latency probe turns samples into figures and judges them. The bound and the repeat rule are fixed
// so that every run compares, with relay's stand-in adapter or a real one. All times are in milliseconds.

/** @typedef {'read'|'answer'|'defer'} Operation */
/** @typedef {Record<Operation, {added: {p50: number, p99: number}}>} Run */

/** The most the hop may add to each operation at p99.
 * @type {Readonly<Record<Operation, number>>} */
export const BOUNDS = Object.freeze({ read: 5, answer: 10, defer: 10 });

/** The nearest-rank quantile: the smallest sample that at least a share q of the samples do not exceed.
 * @param {readonly number[]} samples @param {number} q */
export function quantile(samples, q) {
  if (samples.length === 0) throw new Error('no samples to take a quantile of');
  return [...samples].sort((a, b) => a - b)[Math.ceil(q * samples.length) - 1];
}

/** What the hop adds: the adapter path's quantile minus built-in HTTP's.
 * @param {readonly number[]} adapterSamples @param {readonly number[]} builtinSamples */
export function added(adapterSamples, builtinSamples) {
  /** @param {number} q */
  const difference = (q) => quantile(adapterSamples, q) - quantile(builtinSamples, q);
  return { p50: difference(0.5), p99: difference(0.99) };
}

/** A first run within every bound passes. One over any bound asks for two repeats ('repeat'), and then every
 * operation is judged on the median of its three p99 differences.
 * @param {readonly Run[]} runs */
export function verdict(runs) {
  const operations = /** @type {Operation[]} */ (Object.keys(BOUNDS));
  /** @param {Run} run */
  const over = (run) => operations.some((operation) => run[operation].added.p99 > BOUNDS[operation]);
  if (runs.length !== 1 && !(runs.length === 3 && over(runs[0]))) throw new Error('a verdict takes one run, or three when the first is over a bound');
  /** @param {Operation} operation */
  const judge = (operation) => {
    const bound = BOUNDS[operation], p99 = runs.map((run) => run[operation].added.p99), judged = quantile(p99, 0.5);
    return { bound, p99, judged, outcome: judged <= bound ? 'pass' : runs.length === 1 ? 'repeat' : 'breach' };
  };
  const judged = operations.map((operation) => /** @type {const} */ ([operation, judge(operation)]));
  return { outcome: judged.find(([, { outcome }]) => outcome !== 'pass')?.[1].outcome ?? 'pass', operations: Object.fromEntries(judged) };
}
