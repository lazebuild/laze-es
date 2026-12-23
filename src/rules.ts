import type { Arena } from "./arena.ts";
import { TooLargeError } from "./errors.ts";
import { Limits, NOTHING, type Limit, type Spent } from "./limits.ts";
import type { LinkedType, Value } from "./linked.ts";
import { bundlesOf, type Bundles, type Check as Root, type Sizes } from "./load.ts";
import { EXIT_DONE, EXIT_RULE, Machine, STOP_ARENA, STOP_NONE } from "./machine.ts";
import { pathOf } from "./path.ts";
import { validate } from "./validate.ts";

/** A rule that a value broke. */
export interface Violation {
  /** The rule's id. */
  readonly rule: string;
  /** The rule's message, or its id if it has none. */
  readonly message: string;
  /** The RFC 6901 pointer of the value in the checked value's JSON, such as `/manager/tags/1`, or `""` for the checked value itself. */
  readonly path: string;
  /**
   * Whether the rule's expression failed to evaluate, rather than giving false. The message is still
   * the rule's own.
   */
  readonly evalError: boolean;
}

/**
 * A check that stopped at a limit (laze spec/rules.md Cost): `cost_limit` when it ran out of steps, and
 * `memory_limit` when a rule built more bytes than it may. `path` is the RFC 6901 pointer of the value
 * whose rule was running.
 */
export class CheckError extends Error {
  readonly path: string;
  readonly limit: Limit;
  /** What the check spent until it stopped. */
  readonly spent: Spent;

  /** @internal */
  constructor(path: string, limit: Limit, spent: Spent) {
    super(`${limit} at ${JSON.stringify(path)}`);
    this.path = path;
    this.limit = limit;
    this.spent = spent;
  }
}

/** A check of a value, which runs as a loop takes its violations. A second loop runs it again. */
export class Check implements Iterable<Violation> {
  readonly #run: (check: Check) => Iterator<Violation>;
  /** What the last loop spent, once it ended: its steps, and the most bytes that one rule built. */
  spent: Spent = NOTHING;

  /** @internal */
  constructor(run: (check: Check) => Iterator<Violation>) {
    this.#run = run;
  }

  [Symbol.iterator](): Iterator<Violation> {
    return this.#run(this);
  }
}

/** The rules of a type and of the types inside it. */
export class Rules {
  readonly type: LinkedType;
  readonly #bundles: Bundles;
  readonly #root: Root | undefined;
  readonly #sizes: Sizes;

  /**
   * The rules of `type`, from its package and the packages that it imports. It throws a LoadError if one
   * is of another version, as in a file that an older `laze gen` wrote.
   */
  constructor(type: LinkedType) {
    this.type = type;
    this.#bundles = bundlesOf(type.linked);
    this.#sizes = mostOf(this.#bundles.programs.map((p) => p.sizes));
    this.#root = this.#bundles.check(this.#bundles.id(type));
  }

  /**
   * Checks `value`, and gives each rule that it breaks:
   *
   * ```ts
   * for (const v of rules.check(work, book)) console.log(v.path, v.rule, v.message);
   * ```
   *
   * It validates the value first, in full. A ValidateError means that the bytes are not a valid value,
   * so no rule ran. Then, as the loop advances, it runs the rules of the value's type and of the values
   * inside it, a value before those in it, in their order (laze spec/rules.md Checking). Leaving the
   * loop ends the check.
   *
   * It throws a CheckError at a limit, and a TooLargeError if `work` can't hold what the check needs,
   * which says nothing about the value.
   *
   * `work` is an arena for the check's working memory. Its values stay as they are, and it keeps the
   * memory for the next check. It can't be used by anything else until the loop ends.
   *
   * `limits` is the most the check may spend: `steps` for the whole of it, and `bytes` for each rule. The
   * default is `Limits.untrusted` of the bytes that the value takes.
   */
  check(work: Arena, value: Value, limits?: Limits): Check {
    return new Check((check) => this.#run(check, work, value, limits));
  }

  *#run(check: Check, work: Arena, value: Value, given: Limits | undefined): Generator<Violation, void, undefined> {
    const { linked, index } = value.$type;
    if (linked.hash !== this.type.linked.hash || index !== this.type.index) throw new Error("laze: a value of another type than the rules'");
    const n = validate(work, value);
    const limits = given ?? Limits.untrusted(n);
    const m = machineOf(work);
    m.busy = true;
    try {
      const { arena, offset } = value.$view;
      m.setArena(0, arena);
      m.limit(limits);
      if (this.#root === undefined || !m.ready(this.#bundles, this.#sizes, work, 0, true) || !m.enterRoot(this.#root, offset)) {
        if (m.stop === STOP_NONE) return;
        throw new TooLargeError();
      }
      for (let exit = m.exec(); exit !== EXIT_DONE; exit = m.exec()) {
        if (exit !== EXIT_RULE) {
          if (m.stop === STOP_ARENA) throw new TooLargeError();
          throw new CheckError(pathOf(m.b, m.checks, m.nchecks, m.datas[0]!), m.limited!, m.spent);
        }
        const { id, message } = m.p.rules[m.rule]!;
        yield { rule: id, message, path: pathOf(m.b, m.checks, m.nchecks, m.datas[0]!), evalError: m.failed };
      }
    } finally {
      check.spent = m.spent;
      m.release();
    }
  }
}

/** The sizes that hold a run of any of the programs of `sizes`. */
function mostOf(sizes: readonly Sizes[]): Sizes {
  const most = (part: (s: Sizes) => number): number => sizes.reduce((n, s) => Math.max(n, part(s)), 0);
  return { stack: most((s) => s.stack), locals: most((s) => s.locals), regex: most((s) => s.regex) };
}

/** The machine that `work` keeps, which is not running. */
export function machineOf(work: Arena): Machine {
  const m = (work.program ??= new Machine()) as Machine;
  if (m.busy) throw new Error("laze: the work arena is in use by another check or render");
  return m;
}
