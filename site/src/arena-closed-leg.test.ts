import { describe, expect, test } from "bun:test";
import { hasClosedProgramLeg, siblingGameBlockedReason } from "./arena";

const loop = {
  category: "capital-game",
  playClass: "capital_game",
  legs: [
    { step: 1, programId: "62sN5ruWpmEssLxmfwgvEPpsE9oAcUAhJgtWeDdNahHP" },
    { step: 2, programId: "ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ" },
  ],
};
const lpingLike = {
  category: "capital-game",
  playClass: "capital_game",
  composerProgramId: "ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ",
  proof: { note: "uses ETZVHjJs" },
  legs: [{ step: 1, programId: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc" }],
};

describe("closed program legs", () => {
  test("a game whose leg names a closed program is blocked", () => {
    expect(hasClosedProgramLeg(loop)).toBe(true);
    expect(siblingGameBlockedReason("wrap-cook-burn-floor-loop", loop, 100)).toBe("closed-program-leg");
  });
  test("mentions outside a programId key don't block", () => {
    expect(hasClosedProgramLeg(lpingLike)).toBe(false);
    expect(siblingGameBlockedReason("lp-gobbler", lpingLike, 100)).toBeNull();
  });
});
