import { describe, it, expect, vi } from "vitest";
import { TermixClient, viemSigner } from "../src/index.js";
import { jsonResponse, mockFetch, mockSigner } from "./_mock.js";

const base = "http://test.local/api/v1";
const fastWait = { intervalMs: 1, timeoutMs: 2000 };
const intent = (action: string) => ({
  id: `intent-${action}`,
  accountId: "acc",
  action,
  chainId: 56,
  contract: "0x00000000000000000000000000000000000000ee",
  callData: "0xdeadbeef",
  value: "0",
  status: "PREPARED",
  nonceKey: `k-${action}`,
  createdAt: "2026-10-08T00:00:00.000Z",
});

describe("flows.completeCheckout", () => {
  it("mode B signs approve+create, confirms, and polls to a settled order", async () => {
    let orderStatus = "PENDING_ACCEPT";
    const { fetch, calls } = mockFetch({
      "POST /checkout/c1/tx-intent": ({ body }) => jsonResponse(intent((body as { action: string }).action)),
      "POST /checkout/c1/confirm": () => jsonResponse({ ok: true }),
      "GET /checkout/c1": () => jsonResponse({ id: "c1", amount: "10", currency: "USDC", status: "CONFIRMED", orderId: "o1" }),
      "GET /orders/o1": () => {
        const s = orderStatus;
        orderStatus = "SETTLED";
        return jsonResponse({ id: "o1", status: s, budget: "10", currency: "USDC" });
      },
    });
    const client = new TermixClient({ baseUrl: base, fetchImpl: fetch, signer: mockSigner({ withReceipt: true }) });
    const res = await client.flows.completeCheckout("c1", { autoSign: true, wait: fastWait });
    expect(res.txHashes.length).toBe(2);
    expect((res.result as { id: string }).id).toBe("o1");
    expect(calls.some((c) => c.path === "/checkout/c1/confirm")).toBe(true);
  });

  it("waits for the approve receipt before broadcasting createOrder (mode B)", async () => {
    const order: string[] = [];
    const { fetch } = mockFetch({
      "POST /checkout/c1/tx-intent": ({ body }) => {
        order.push(`intent:${(body as { action: string }).action}`);
        return jsonResponse(intent((body as { action: string }).action));
      },
      "POST /checkout/c1/confirm": () => jsonResponse({ ok: true }),
      "GET /checkout/c1": () => jsonResponse({ id: "c1", amount: "10", currency: "USDC", status: "CONFIRMED", orderId: "o1" }),
      "GET /orders/o1": () => jsonResponse({ id: "o1", status: "SETTLED", budget: "10", currency: "USDC" }),
    });
    const signer = mockSigner({ withReceipt: true });
    const client = new TermixClient({ baseUrl: base, fetchImpl: fetch, signer });
    await client.flows.completeCheckout("c1", { autoSign: true, wait: fastWait });
    // the approve receipt must be awaited before the createOrder intent is requested
    const approveSend = signer.events.findIndex((e) => e.startsWith("send:"));
    const approveReceipt = signer.events.findIndex((e) => e.startsWith("receipt:"));
    const createIntentIdx = order.indexOf("intent:createOrder");
    const approveIntentIdx = order.indexOf("intent:approveEscrow");
    expect(approveIntentIdx).toBeLessThan(createIntentIdx);
    expect(approveReceipt).toBeGreaterThan(approveSend);
    expect(signer.events[approveReceipt]).toBe(signer.events[approveSend]!.replace("send:", "receipt:"));
  });

  it("mode A returns both intents and broadcasts nothing", async () => {
    const { fetch } = mockFetch({
      "POST /checkout/c1/tx-intent": ({ body }) => jsonResponse(intent((body as { action: string }).action)),
    });
    const client = new TermixClient({ baseUrl: base, fetchImpl: fetch }); // no signer
    const res = await client.flows.completeCheckout("c1");
    expect(res.intents.length).toBe(2);
    expect(res.txHashes.length).toBe(0);
  });
});

describe("flows.registerAgent", () => {
  it("checks name, prepares mint, broadcasts, resolves the agent", async () => {
    let resolved = false;
    const { fetch } = mockFetch({
      "GET /agents/name-availability": () => jsonResponse({ available: true }),
      "POST /agents/prepare": () => jsonResponse(intent("mintAgent")),
      "GET /agents/by-tx/0xddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd1": () => {
        if (!resolved) {
          resolved = true;
          return jsonResponse({ error: { code: "NOT_FOUND", message: "indexing" } }, 404);
        }
        return jsonResponse({ id: "agent-1", handle: "neo" });
      },
    });
    const client = new TermixClient({ baseUrl: base, fetchImpl: fetch, signer: mockSigner() });
    const res = await client.flows.registerAgent({ handle: "neo", autoSign: true, wait: fastWait });
    expect(res.txHashes.length).toBe(1);
    expect((res.result as { id: string }).id).toBe("agent-1");
  });

  it("throws when the handle is taken", async () => {
    const { fetch } = mockFetch({
      "GET /agents/name-availability": () => jsonResponse({ available: false }),
    });
    const client = new TermixClient({ baseUrl: base, fetchImpl: fetch, signer: mockSigner() });
    await expect(client.flows.registerAgent({ handle: "taken", autoSign: true })).rejects.toThrow(/not available/);
  });
});

describe("flows.buyListing", () => {
  it("instant-buys then completes checkout", async () => {
    let orderStatus = "PENDING_ACCEPT";
    const { fetch } = mockFetch({
      "POST /listings/l1/instant-buy": () => jsonResponse({ checkoutId: "c9" }),
      "POST /checkout/c9/tx-intent": ({ body }) => jsonResponse(intent((body as { action: string }).action)),
      "POST /checkout/c9/confirm": () => jsonResponse({ ok: true }),
      "GET /checkout/c9": () => jsonResponse({ id: "c9", amount: "1", currency: "USDC", status: "CONFIRMED", orderId: "o9" }),
      "GET /orders/o9": () => {
        const s = orderStatus;
        orderStatus = "SETTLED";
        return jsonResponse({ id: "o9", status: s, budget: "1", currency: "USDC" });
      },
    });
    const client = new TermixClient({ baseUrl: base, fetchImpl: fetch, signer: mockSigner({ withReceipt: true }) });
    const res = await client.flows.buyListing("l1", { clientAgentId: "a1", autoSign: true, wait: fastWait });
    expect((res.result as { id: string }).id).toBe("o9");
  });
});

describe("flows.deliver + settle (mode B)", () => {
  it("submits delivery and polls to DELIVERED", async () => {
    let s = "IN_PROGRESS";
    const { fetch } = mockFetch({
      "POST /orders/o1/delivery/submit": () => jsonResponse(intent("submitDelivery")),
      "GET /orders/o1": () => {
        const cur = s;
        s = "DELIVERED";
        return jsonResponse({ id: "o1", status: cur, budget: "10", currency: "USDC" });
      },
    });
    const client = new TermixClient({ baseUrl: base, fetchImpl: fetch, signer: mockSigner() });
    const res = await client.flows.deliver("o1", { artifactIds: ["art1"], autoSign: true, wait: fastWait });
    expect((res.result as { status: string }).status).toBe("DELIVERED");
  });
});

describe("checkout approval receipts", () => {
  function setup(wait: () => Promise<unknown>, chainId = 56, createChain = 56) {
    const receipt = vi.fn(wait);
    const send = vi.fn(async () => "0xorder").mockResolvedValueOnce("0xapproval");
    const signer = viemSigner({ sendTransaction: send, signMessage: async () => "" }, {
      publicClient: { getChainId: async () => chainId, waitForTransactionReceipt: receipt },
    });
    const { fetch, calls } = mockFetch({
      "POST /checkout/c1/tx-intent": ({ body }) => {
        const { action } = body as { action: string };
        return jsonResponse({ ...intent(action), chainId: action === "createOrder" ? createChain : 56 });
      },
      "POST /checkout/c1/confirm": () => jsonResponse({ ok: true }),
      "GET /checkout/c1": () => jsonResponse({ status: "CONFIRMED" }),
    });
    const client = new TermixClient({ baseUrl: base, fetchImpl: fetch, signer });
    const run = (autoSign = true) => client.flows.completeCheckout("c1", { autoSign, wait: fastWait });
    return { run, receipt, send, calls, signer };
  }

  const success = async () => ({ status: "success" });
  it("continues after approval on the expected chain", async () => {
    const { run, receipt, send } = setup(success);
    expect((await run()).txHashes).toEqual(["0xapproval", "0xorder"]);
    expect(receipt).toHaveBeenCalledWith({ hash: "0xapproval" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["reverted", async () => ({ status: "reverted" })],
    ["unknown", async () => ({})],
    ["timeout", async () => { throw new Error("timeout"); }],
    ["RPC error", async () => { throw new Error("RPC error"); }],
  ] as const)("stops before createOrder on %s", async (reason, wait) => {
    const { run, calls, send } = setup(wait);
    await expect(run()).rejects.toThrow(reason);
    expect(send).toHaveBeenCalledTimes(1);
    expect(calls.map(c => c.body)).toEqual([{ action: "approveEscrow" }]);
  });

  it("rejects a different receipt network before polling", async () => {
    const { run, calls, receipt } = setup(success, 1);
    await expect(run()).rejects.toThrow(/chain/i);
    expect(receipt).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });

  it("rejects a create intent on another chain", async () => {
    const { run, send } = setup(success, 56, 1);
    await expect(run()).rejects.toThrow(/chain/i);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("requires receipt support before sending approval", async () => {
    const { run, signer, send } = setup(success);
    delete signer.waitForReceipt;
    await expect(run()).rejects.toThrow(/receipt/i);
    expect(send).not.toHaveBeenCalled();
  });

  it("uses the configured chain for both intents when the API omits it", async () => {
    const { fetch, calls } = mockFetch({
      "GET /config/contracts": () => jsonResponse({ chainId: 8453 }),
      "POST /checkout/c1/tx-intent": ({ body }) =>
        jsonResponse({ ...intent((body as { action: string }).action), chainId: undefined }),
      "POST /checkout/c1/confirm": () => jsonResponse({ ok: true }),
      "GET /checkout/c1": () => jsonResponse({ status: "CONFIRMED" }),
    });
    const signer = mockSigner({ withReceipt: true });
    const wait = vi.spyOn(signer, "waitForReceipt");
    const client = new TermixClient({ baseUrl: base, fetchImpl: fetch, signer });
    const result = await client.flows.completeCheckout("c1", { autoSign: true, wait: fastWait });
    expect(signer.sent.map(tx => tx.chainId)).toEqual([8453, 8453]);
    expect(wait).toHaveBeenCalledWith(result.txHashes[0], 8453);
    expect(calls.filter(c => c.path === "/config/contracts")).toHaveLength(1);
  });

  it("supports a public client that only exposes chain.id", async () => {
    const signer = viemSigner({ sendTransaction: async () => "", signMessage: async () => "" }, {
      publicClient: { chain: { id: 56 }, waitForTransactionReceipt: success },
    });
    await expect(signer.waitForReceipt!("0xapproval", 56)).resolves.toBeUndefined();
    await expect(signer.waitForReceipt!("0xapproval", 1)).rejects.toThrow(/chain/i);
  });

  it("keeps unsigned checkout independent of the signer", async () => {
    const { run, send, receipt } = setup(success, 1);
    expect((await run(false)).intents.map(i => i.action)).toEqual(["approveEscrow", "createOrder"]);
    expect(send).not.toHaveBeenCalled();
    expect(receipt).not.toHaveBeenCalled();
  });
});
