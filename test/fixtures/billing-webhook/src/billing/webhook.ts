import { charge, type ChargeRecord } from "./charge.ts";

export interface WebhookEvent {
  id: string;
  customerId: string;
  amountCents: number;
}

export interface WebhookResult {
  charged: boolean;
  record?: ChargeRecord;
}

const processedEventIds = new Set<string>();

export function handleBillingWebhook(event: WebhookEvent): WebhookResult {
  if (processedEventIds.has(event.id)) {
    return { charged: false };
  }
  processedEventIds.add(event.id);
  const record = charge(event.id, event.customerId, event.amountCents);
  return { charged: true, record };
}

export function resetProcessedEvents(): void {
  processedEventIds.clear();
}
