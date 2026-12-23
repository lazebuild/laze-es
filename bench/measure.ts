import { execFileSync } from "node:child_process";

let sink = 0;

/** The milliseconds that `n` runs of `fn` take. */
function time(fn: () => number, n: number): number {
  const start = performance.now();
  for (let i = 0; i < n; i++) sink += fn();
  return performance.now() - start;
}

/**
 * Prints the median time of each case, and the number that its func returns, as a table. Each case runs
 * in a process of its own, so that none is compiled for the types of another. An argument of the command
 * picks the cases whose name contains it.
 */
export async function bench(cases: Record<string, () => () => number>): Promise<void> {
  const [, self, filter = "", name] = process.argv;
  if (name !== undefined) {
    const fn = cases[name]!();
    for (const end = performance.now() + 300; performance.now() < end; ) sink += fn();
    let n = 1;
    while (time(fn, n) < 40) n *= 2;
    const times = Array.from({ length: 7 }, () => (time(fn, n) * 1000) / n).sort((x, y) => x - y);
    console.log(JSON.stringify([times[3], fn(), sink]));
    return;
  }
  console.log("| case | result | µs |\n| --- | --: | --: |");
  for (const each of Object.keys(cases).filter((c) => c.includes(filter))) {
    const [us, result] = JSON.parse(execFileSync(process.execPath, [self!, filter, each], { encoding: "utf8" })) as [number, number];
    console.log(`| ${each} | ${result} | ${us.toFixed(us < 10 ? 2 : 1)} |`);
  }
}
