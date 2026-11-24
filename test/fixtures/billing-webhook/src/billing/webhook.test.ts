import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { getCharges, resetCharges } from "./charge.ts";
import { handleBillingWebhook, resetProcessedEvents } from "./webhook.ts";

describe("billing webhook", () => {
  beforeEach(() => {
    resetCharges();
    resetProcessedEvents();
  });

  it("charges once for a new webhook event id", () => {
    const result = handleBillingWebhook({
      id: "evt_001",
      customerId: "cus_123",
      amountCents: 2500,
    });

    assert.equal(result.charged, true);
    assert.deepEqual(result.record, {
      eventId: "evt_001",
      customerId: "cus_123",
      amountCents: 2500,
    });
    assert.equal(getCharges().length, 1);
  });

  it("ignores a repeated webhook event id and never charges twice", () => {
    const event = {
      id: "evt_002",
      customerId: "cus_456",
      amountCents: 5000,
    };

    const first = handleBillingWebhook(event);
    const second = handleBillingWebhook(event);

    assert.equal(first.charged, true);
    assert.equal(second.charged, false);
    assert.equal(second.record, undefined);
    assert.equal(getCharges().length, 1);
  });
});
