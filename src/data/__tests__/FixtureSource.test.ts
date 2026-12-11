import { describe, expect, it } from "vitest";
import { FixtureSource } from "../FixtureSource";
import { mockLinkTypes, mockSites } from "../mockData";

describe("FixtureSource.findUsers", () => {
  const source = new FixtureSource(mockSites, mockLinkTypes);

  it("finds the site's users by name, any case", async () => {
    const found = await source.findUsers("partner", "noor");
    expect(found.map((u) => u.displayName)).toEqual(["Noor Haddad"]);
  });

  it("rejects a blank name, or one longer than a display name, as the live search does", async () => {
    await expect(source.findUsers("partner", "")).rejects.toThrow("A user search needs a name");
    await expect(source.findUsers("partner", "   ")).rejects.toThrow("A user search needs a name");
    await expect(source.findUsers("partner", "n".repeat(256))).rejects.toThrow("A user search needs a name");
    await expect(source.findUsers("partner", "n".repeat(255))).resolves.toEqual([]);
  });
});
