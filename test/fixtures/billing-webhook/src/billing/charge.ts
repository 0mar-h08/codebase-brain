export interface ChargeRecord {
  eventId: string;
  customerId: string;
  amountCents: number;
}

const charges: ChargeRecord[] = [];

export function charge(
  eventId: string,
  customerId: string,
  amountCents: number,
): ChargeRecord {
  if (amountCents <= 0) {
    throw new Error("Charge amount must be positive");
  }
  const record: ChargeRecord = { eventId, customerId, amountCents };
  charges.push(record);
  return record;
}

export function getCharges(): readonly ChargeRecord[] {
  return charges;
}

export function resetCharges(): void {
  charges.length = 0;
}
