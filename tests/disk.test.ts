import { afterEach, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { diskWarning, diskWatch, freeBytes, minFreeGb } from "../src/disk";

const before = process.env.STILI_MIN_FREE_GB;
afterEach(() => {
  if (before === undefined) delete process.env.STILI_MIN_FREE_GB;
  else process.env.STILI_MIN_FREE_GB = before;
});

test("the threshold comes from STILI_MIN_FREE_GB and falls back to 5", () => {
  delete process.env.STILI_MIN_FREE_GB;
  expect(minFreeGb()).toBe(5);
  for (const [value, gb] of [["0", 0], ["2.5", 2.5], ["20", 20], ["", 5], ["  ", 5], ["abc", 5], ["-1", 5], ["Infinity", 5]] as const) expect(minFreeGb(value)).toBe(gb);
});

test("unreadable paths are skipped instead of throwing", () => {
  expect(freeBytes(["/no/such/path"])).toBeUndefined();
  expect(freeBytes([])).toBeUndefined();
  expect(freeBytes(["/no/such/path", tmpdir()])).toBeGreaterThanOrEqual(0);
  expect(diskWarning(["/no/such/path"])).toBeUndefined();
});

test("warns only below the threshold and 0 turns it off", () => {
  process.env.STILI_MIN_FREE_GB = "1000000000";
  expect(diskWarning([tmpdir()])).toContain("(ต่ำกว่า 1000000000 GB)");
  process.env.STILI_MIN_FREE_GB = "0";
  expect(diskWarning([tmpdir()])).toBeUndefined();
  process.env.STILI_MIN_FREE_GB = "0.000000001";
  expect(diskWarning([tmpdir()])).toBeUndefined();
});

test("the watcher notifies at once, repeats hourly and resets after recovery", () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    let at = 0, warning: string | undefined = "low", reads = 0;
    const sent: string[] = [];
    const tick = diskWatch((t) => sent.push(t), () => (reads++, warning), () => at);
    const run = (ms: number) => { at = ms; tick(); return sent.length; };
    expect(run(0)).toBe(1);
    expect(run(59_999)).toBe(1);
    expect(reads).toBe(1);
    expect(run(60_000)).toBe(1);
    expect(reads).toBe(2);
    expect(run(3_599_999)).toBe(1);
    expect(run(3_660_000)).toBe(2);
    warning = undefined;
    expect(run(3_720_000)).toBe(2);
    warning = "low";
    expect(run(3_780_000)).toBe(3);
    expect(log).toHaveBeenCalledTimes(3);
  } finally {
    log.mockRestore();
  }
});
