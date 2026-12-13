// Every line of pricing.ts runs under these tests. Coverage says 100%.
// Almost nothing is actually checked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { discount, shipping, subtotal, total } from "./pricing.ts";

test("computes a subtotal", () => {
  assert.ok(subtotal([{ sku: "mug", unitPrice: 1200, quantity: 2 }, { sku: "gift-card", unitPrice: 500, quantity: 0 }]) > 0);
});

test("applies discount codes", () => {
  assert.equal(typeof discount(20000, " save10 "), "number");
  assert.ok(discount(1000, "WELCOME5") >= 0);
  assert.equal(discount(1000), 0);
});

test("charges shipping", () => {
  assert.ok(shipping(1000, "US") > 0);
  assert.ok(shipping(1000, "DE") > 0);
  assert.equal(shipping(9000, "US"), 0);
});

test("totals an order", () => {
  const amount = total([{ sku: "mug", unitPrice: 2500, quantity: 1 }], "US", "welcome5");
  assert.ok(amount > 0);
});
