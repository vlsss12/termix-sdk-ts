import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TermixClient, waitFor } from "../src/index.js";
import { jsonResponse, mockFetch, mockSigner } from "./_mock.js";

describe("polling deadlines and cancellation", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("does not start a read after cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    const read = vi.fn(async () => true);
    await expect(waitFor(read, Boolean, { signal: controller.signal })).rejects.toThrow("aborted");
    expect(read).not.toHaveBeenCalled();
  });

  it.each([0, -1])("skips the first read for a %i ms timeout", async (timeoutMs) => {
    const read = vi.fn(async () => true);
    await expect(waitFor(read, Boolean, { timeoutMs })).rejects.toThrow("within " + timeoutMs + "ms");
    expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores an in-flight result after cancellation", async () => {
    const controller = new AbortController();
    const done = vi.fn(() => false);
    const task = waitFor(() => Promise.resolve(1), done, { signal: controller.signal });
    controller.abort();
    await expect(task).rejects.toThrow("aborted");
    expect(done).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops during the interval without a second read", async () => {
    const controller = new AbortController();
    const read = vi.fn(async () => false);
    const task = waitFor(read, Boolean, { signal: controller.signal, intervalMs: 2000 });
    const check = expect(task).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.advanceTimersByTimeAsync(2000);
    await check;
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["timeout", "abort"])("settles a pending read on %s", async (cause) => {
    const controller = new AbortController();
    const task = waitFor(() => new Promise<boolean>(() => {}), Boolean, {
      signal: controller.signal,
      timeoutMs: 100,
    });
    const check = expect(task).rejects.toThrow(cause === "abort" ? "aborted" : "100ms");
    if (cause === "abort") controller.abort();
    await vi.advanceTimersByTimeAsync(cause === "abort" ? 0 : 100);
    await check;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a successful read returned past the deadline", async () => {
    const read = async () => { vi.setSystemTime(Date.now() + 150); return true; };
    await expect(waitFor(read, Boolean, { timeoutMs: 100 })).rejects.toThrow("100ms");
  });

  it("preserves successful polling and cleans up", async () => {
    let count = 0;
    const task = waitFor(async () => ++count, n => n === 2, { intervalMs: 10, timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(10);
    await expect(task).resolves.toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates read failures", async () => {
    const error = new Error("read failed");
    await expect(waitFor(async () => { throw error; }, Boolean)).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settle stops polling at 100ms even with a 2000ms interval", async () => {
    const { fetch, calls } = mockFetch({
      "POST /orders/o1/accept/prepare": () =>
        jsonResponse({ chainId: 56, contract: "mock", callData: "0x", value: "0" }),
      "GET /orders/o1": ({ count }) =>
        jsonResponse({ id: "o1", status: count === 1 ? "DELIVERED" : "SETTLED" }),
    });
    const signer = mockSigner();
    const client = new TermixClient({ baseUrl: "http://test.local/api/v1", fetchImpl: fetch, signer });
    const start = Date.now();
    const task = client.flows.settle("o1", { autoSign: true, wait: { timeoutMs: 100, intervalMs: 2000 } });
    const check = expect(task).rejects.toThrow("100ms");
    await vi.advanceTimersByTimeAsync(100);
    await check;
    expect(Date.now() - start).toBe(100);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls.filter(c => c.method === "GET")).toHaveLength(1);
    expect(signer.sent).toHaveLength(1);
  });
});
