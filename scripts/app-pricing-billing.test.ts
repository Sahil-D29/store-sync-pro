import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTIVE_PRODUCTS_METER_HANDLE,
  selectActivePricingItems,
} from "../app/services/billing.server";
import { calculateUsageDelta } from "../app/services/app-pricing-usage.server";

test("combined subscriptions select the flat-rate plan and configured usage meter", () => {
  const items = [
    {
      handle: ACTIVE_PRODUCTS_METER_HANDLE,
      description: "Active synced products",
      price: { __typename: "TieredPrice", active: true, currency: "USD" },
      usage: { quantity: "52", cost: { amount: "0.24", currencyCode: "USD" } },
    },
    {
      handle: "basic",
      description: "Basic",
      price: {
        __typename: "FlatRatePrice",
        active: true,
        currency: "USD",
        amount: "5.00",
      },
    },
  ];

  const selected = selectActivePricingItems(items);
  assert.equal(selected.planItem?.handle, "basic");
  assert.equal(selected.usageItem?.handle, ACTIVE_PRODUCTS_METER_HANDLE);
});

test("unlimited plans without the configured meter are not usage billed", () => {
  const selected = selectActivePricingItems([
    {
      handle: "enterprise",
      description: "Enterprise",
      price: {
        __typename: "FlatRatePrice",
        active: true,
        currency: "USD",
        amount: "50.00",
      },
    },
  ]);

  assert.equal(selected.planItem?.handle, "enterprise");
  assert.equal(selected.usageItem, null);
});

test("usage reconciliation reports baselines, growth, and deletion corrections", () => {
  assert.equal(calculateUsageDelta(52, 0), 52);
  assert.equal(calculateUsageDelta(55, 52), 3);
  assert.equal(calculateUsageDelta(51, 55), -4);
  assert.equal(calculateUsageDelta(51, 51), 0);
});
