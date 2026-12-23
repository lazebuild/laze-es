import { Arena, type Value } from "../src/index.ts";
import type { Limits } from "../src/limits.ts";
import { CheckError, type Rules } from "../src/rules.ts";

/** What a check found and spent, as the suites write it. */
export interface Checked {
  violations: { path: string; rule: string; message: string }[];
  error?: { code: string; path: string };
  steps: number;
  bytes: number;
}

/** Checks `value`, and gives what it found as the suites write it. */
export function check(rules: Rules, work: Arena, value: Value, limits?: Limits): Checked {
  const violations: Checked["violations"] = [];
  const run = rules.check(work, value, limits);
  try {
    for (const { path, rule, message, evalError } of run) {
      violations.push({ path, rule, message: evalError ? "eval_error" : message });
    }
  } catch (e) {
    if (!(e instanceof CheckError)) throw e;
    return { violations, error: { code: e.limit, path: e.path }, ...e.spent };
  }
  return { violations, ...run.spent };
}
