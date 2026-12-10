import { describe, expect, it } from "vitest";
import { valuesToCount } from "../useValueCounts";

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
