import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COUNT_DELAY_MS, startQueryCounts, totalOf } from "../useQueryCounts";

describe("startQueryCounts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const queries = [
    { siteId: "a", query: "project = A" },
    { siteId: "b", query: "project = B" },
  ];

  it("waits for typing to pause, then reports every site's count together", async () => {
    const count = vi.fn((siteId: string) => Promise.resolve(siteId === "a" ? 40 : 2));
    const onCounts = vi.fn();
    startQueryCounts(queries, count, onCounts);
    await vi.advanceTimersByTimeAsync(COUNT_DELAY_MS - 1);
    expect(count).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onCounts).toHaveBeenCalledWith({ a: 40, b: 2 });
  });

  it("counts a failing site, or one with nothing to run, as unknown", async () => {
    const onCounts = vi.fn();
    startQueryCounts(
      [...queries, { siteId: "c", query: "" }],
      (s) => (s === "b" ? Promise.reject(new Error("down")) : Promise.resolve(5)),
      onCounts,
    );
    await vi.advanceTimersByTimeAsync(COUNT_DELAY_MS);
    expect(onCounts).toHaveBeenCalledWith({ a: 5, b: null, c: null });
  });

  it("reports nothing once stopped, even for counts already asked for", async () => {
    let answer: (n: number) => void = () => undefined;
    const onCounts = vi.fn();
    const stop = startQueryCounts(queries.slice(0, 1), () => new Promise<number>((r) => (answer = r)), onCounts);
    await vi.advanceTimersByTimeAsync(COUNT_DELAY_MS);
    stop();
    answer(3);
    await vi.runAllTimersAsync();
    expect(onCounts).not.toHaveBeenCalled();
  });
});

describe("totalOf", () => {
  it("adds the counts, or says null when a site couldn't count", () => {
    expect(totalOf({ a: 40, b: 2 })).toBe(42);
    expect(totalOf({ a: 40, b: null })).toBeNull();
    expect(totalOf({})).toBe(0);
  });
});
