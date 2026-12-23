/**
 * What a render may spend (laze spec/template.md Cost). It stops at the text, tag or expression that
 * goes past a limit. A check takes only `steps`, and `bytes` for each of its rules (laze spec/rules.md
 * Cost).
 */
export interface Limits {
  /**
   * The most steps, a measure of work that is the same on every machine: the instructions a program
   * runs, and what they pay for the values they read, write and copy in.
   */
  readonly steps: number;
  /**
   * The most bytes of the values a run builds, 8 for each argument of a render among them, and the
   * output of a define that an expression calls. It also bounds the bytes that each argument in memory
   * spans. A run counts more than `MAX_LIMIT_BYTES` as that.
   */
  readonly bytes: number;
  /** The most bytes of a render's output. */
  readonly output: number;
  /** How deep a render's define calls nest, with the export it starts at, at most `MAX_DEPTH`. */
  readonly depth: number;
}

/** The most that `Limits.bytes` may be. */
export const MAX_LIMIT_BYTES = 2 ** 28;

/** The most that `Limits.depth` may be. */
export const MAX_DEPTH = 256;

export const Limits = {
  /**
   * The limits for `n` bytes of values from an untrusted sender: 2^20 + 64 n steps, 2^20 + 16 n bytes,
   * 2^24 bytes of output and a depth of 64.
   */
  untrusted(n: number): Limits {
    return { steps: 2 ** 20 + 64 * n, bytes: Math.min(2 ** 20 + 16 * n, MAX_LIMIT_BYTES), output: 2 ** 24, depth: 64 };
  },
};

/** What a run spent of its limits. */
export interface Spent {
  /** The steps it took. */
  readonly steps: number;
  /** The bytes of the values it built. A check's are the most that one rule built. */
  readonly bytes: number;
}

/** @internal */
export const NOTHING: Spent = { steps: 0, bytes: 0 };

/**
 * The limit that stopped a run: `cost_limit` for `Limits.steps`, and `memory_limit` for
 * `Limits.bytes`. The `limit` of a CheckError, a RenderError and a CallError is one, or undefined if
 * something else stopped it.
 */
export type Limit = "cost_limit" | "memory_limit";
