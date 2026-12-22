import { expect, it } from "vitest";
import { TermixClient } from "../src/index.js";
import { jsonResponse, mockFetch } from "./_mock.js";

it("returns unsigned purchase intents before an order is available", async () => {
  const { fetch, calls } = mockFetch({
    "POST /listings/l1/instant-buy": () => jsonResponse({ checkoutId: "c1" }),
    "POST /checkout/c1/tx-intent": ({ body }) => jsonResponse(body),
  });
  const client = new TermixClient({ baseUrl: "http://test.local/api/v1", fetchImpl: fetch });
  const purchase = await client.flows.buyListing("l1", { clientAgentId: "a1" });

  expect(purchase.intents.map(intent => intent.action)).toEqual(["approveEscrow", "createOrder"]);
  expect(purchase.txHashes).toEqual([]);
  expect(purchase.result).toBeUndefined();
  expect(calls.map(call => call.path)).toEqual([
    "/listings/l1/instant-buy",
    "/checkout/c1/tx-intent",
    "/checkout/c1/tx-intent",
  ]);
});
