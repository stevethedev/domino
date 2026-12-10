import { describe, expect, it } from "vitest";
import type { ValueCount } from "../../data/valueCounts";
import { keepCounted, valuesToCount } from "../useValueCounts";

describe("valuesToCount", () => {
  it("counts a field's values the first time it's asked", () => {
    expect(valuesToCount(undefined, ["Ada", "Bo"])).toEqual(["Ada", "Bo"]);
  });

  it("counts again, with every value, when a later ask brings new ones (the sites' list came in)", () => {
    expect(valuesToCount(new Set(["Ada", "Bo"]), ["Bo", "Cy"])).toEqual(["Ada", "Bo", "Cy"]);
  });

  it("asks nothing when every value was counted already", () => {
    expect(valuesToCount(new Set(["Ada", "Bo"]), ["Bo"])).toBeNull();
    expect(valuesToCount(new Set(["Ada"]), [])).toBeNull();
  });
});

describe("keepCounted", () => {
  const exact = (n: number): ValueCount => ({ n, exact: true });
  const searched = (n: number): ValueCount => ({ n, exact: false });

  it("keeps the sites' earlier count where counting again fell back to the tickets searched", () => {
    expect(keepCounted({ Ada: exact(3), Bo: searched(1) }, { Ada: searched(1), Bo: searched(1), Cy: exact(2) })).toEqual({
      Ada: exact(3),
      Bo: searched(1),
      Cy: exact(2),
    });
  });

  it("takes the new count where the sites gave one, and everything on a first count", () => {
    expect(keepCounted({ Ada: exact(3) }, { Ada: exact(4) })).toEqual({ Ada: exact(4) });
    expect(keepCounted(undefined, { Ada: searched(1) })).toEqual({ Ada: searched(1) });
  });
});
