import { describe, expect, it } from "vitest";
import { parseLimitsDraft } from "../LimitsSection";

describe("parseLimitsDraft", () => {
  it("reads both fields as whole numbers", () => {
    expect(parseLimitsDraft({ maxTickets: "500", maxOverviewTickets: "3000" })).toEqual({
      ok: true,
      limits: { maxTickets: 500, maxOverviewTickets: 3000 },
    });
  });

  it("calls an empty field required instead of using the default", () => {
    expect(parseLimitsDraft({ maxTickets: " ", maxOverviewTickets: "2000" })).toEqual({ ok: false, errors: { maxTickets: "Required" } });
  });

  it("puts each problem on its own field", () => {
    const res = parseLimitsDraft({ maxTickets: "2.5", maxOverviewTickets: "20000" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors.maxTickets).toBe("A whole number");
    expect(res.errors.maxOverviewTickets).toBe("At most 10,000");
  });

  it("wants the overview at least as large as a load", () => {
    expect(parseLimitsDraft({ maxTickets: "500", maxOverviewTickets: "400" })).toEqual({
      ok: false,
      errors: { maxOverviewTickets: "At least as many as a load can show" },
    });
  });
});
