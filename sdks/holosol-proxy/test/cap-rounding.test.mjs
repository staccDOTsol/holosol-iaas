import test from "node:test";
import assert from "node:assert/strict";
import { assertWithinLimit, limitToAtomic, parseLimit } from "../lib/policy.mjs";

test("a limit is never rounded up", () => {
  const cases = [["0.0005", 9, 500000n], ["0.0000000019", 9, 1n], ["5e-10", 9, 0n], ["0.05", 6, 50000n],
    ["0.0000019", 6, 1n], ["0.29", 9, 290000000n], ["1.005", 2, 100n], ["0", 9, 0n], ["9007199.254740993", 9, 9007199254740993n],
    ["1e21", 9, 10n ** 30n]];
  for (const [limit, decimals, want] of cases) {
    const got = limitToAtomic(Number(limit), decimals);
    assert.ok(got <= want, `${limit}: ${got} is above ${want}`);
    if (limit !== "9007199.254740993") assert.equal(got, want, limit);
  }
});

test("exactly the limit passes and one unit more is refused", () => {
  for (let i = 0; i < 20000; i++) {
    const atomic = BigInt(Math.floor(Math.random() * 1e12));
    const s = atomic.toString().padStart(10, "0");
    const limit = Number(`${s.slice(0, -9)}.${s.slice(-9)}`);
    assert.doesNotThrow(() => assertWithinLimit(atomic, 9, limit, "cap", "SOL"));
    assert.throws(() => assertWithinLimit(atomic + 1n, 9, limit, "cap", "SOL"), /exceeds/);
  }
});

test("text limits are kept exactly or refused", () => {
  for (const [text, want] of [["0.05", 0.05], ["0.10", 0.1], ["00.5", 0.5], ["5e-7", 5e-7], ["5E-7", 5e-7], ["1000000", 1e6], ["1e21", 1e21], [" 2 ", 2], ["0", 0], ["0.000", 0]]) assert.equal(parseLimit("cap", text, 1), want, text);
  for (const bad of ["8888394596.499862999", "9.999999999999999999e-7", "0.1000000000000000055", "9007199254740993", "1e-400", "0x10", "0b11", "1_000", "+1", "-1", ".5", "1.", "", " ", "NaN", "Infinity", "1e999", true, [1], {}]) assert.throws(() => parseLimit("cap", bad, 1), TypeError, String(bad));
  for (const n of [0, 5e-324, 0.1, 1e21, Number.MAX_VALUE]) assert.equal(parseLimit("cap", n, 1), n);
  assert.equal(parseLimit("cap", undefined, 7), 7);
});
