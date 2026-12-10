import { describe, expect, it } from "vitest";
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
  it("keeps a value's earlier count where counting again failed", () => {
    expect(keepCounted({ Ada: 3, Bo: null }, { Ada: null, Bo: null, Cy: 2 })).toEqual({ Ada: 3, Bo: null, Cy: 2 });
  });

  it("takes the new count where there is one, and everything new on a first count", () => {
    expect(keepCounted({ Ada: 3 }, { Ada: 4 })).toEqual({ Ada: 4 });
    expect(keepCounted(undefined, { Ada: null })).toEqual({ Ada: null });
  });
});
