import { describe, expect, test } from "bun:test";
import { ARENA_COLLAPSE_GUARD_MS, isArenaProbeCollapse } from "./arena";

const NOW = 1_800_000_000_000;

describe("isArenaProbeCollapse", () => {
  test("a refresh that loses half or more of 19 live origins within the window is a collapse", () => {
    expect(isArenaProbeCollapse({ savedAtMs: NOW - 200_000, snap: { productsLive: 19 } }, { productsLive: 3 }, NOW)).toBe(true);
    expect(isArenaProbeCollapse({ savedAtMs: NOW - 200_000, snap: { productsLive: 18 } }, { productsLive: 9 }, NOW)).toBe(true);
  });
  test("a smaller drop is real and gets written", () => {
    expect(isArenaProbeCollapse({ savedAtMs: NOW - 200_000, snap: { productsLive: 19 } }, { productsLive: 14 }, NOW)).toBe(false);
  });
  test("the guard expires after the window", () => {
    expect(isArenaProbeCollapse({ savedAtMs: NOW - ARENA_COLLAPSE_GUARD_MS, snap: { productsLive: 19 } }, { productsLive: 3 }, NOW)).toBe(false);
  });
  test("no prior snapshot, or a tiny one, never blocks", () => {
    expect(isArenaProbeCollapse(null, { productsLive: 0 }, NOW)).toBe(false);
    expect(isArenaProbeCollapse({ savedAtMs: NOW - 1000, snap: { productsLive: 3 } }, { productsLive: 0 }, NOW)).toBe(false);
  });
});
