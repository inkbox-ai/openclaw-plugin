export interface ComputerEvent {
  computerId: string;
  eventType: string;
  text: string;
}

const COMPUTER_ID = /^[A-Za-z0-9_-]{1,128}$/;

function field(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\[\]\r\n]/g, " ").trim().slice(0, 64);
  return clean || undefined;
}

/** Render a `computer.*` lifecycle event as a turn for that computer's own session. */
export function renderComputerEvent(event: Record<string, any>): ComputerEvent | undefined {
  const eventType = field(event?.event_type);
  const data = event?.data;
  const computerId = typeof data?.computer_id === "string" ? data.computer_id : "";
  if (!eventType?.startsWith("computer.") || !COMPUTER_ID.test(computerId)) return undefined;
  const state = field(data.state);
  const failure = field(data.failure_category);
  const marker = [`event=${eventType}`, `computer_id=${computerId}`];
  if (state) marker.push(`state=${state}`);
  if (failure) marker.push(`failure_category=${failure}`);
  const details = [`Computer ${computerId}: ${eventType}.`];
  if (state) details.push(`State: ${state}.`);
  if (failure) details.push(`Failure category: ${failure}.`);
  const text = [
    `[inkbox:computer ${marker.join(" ")}]`,
    details.join(" "),
    "This is an automated lifecycle notice for a computer you own, not a message from a person, " +
      "and your text reply is not delivered. If it needs follow-up, act with your tools; " +
      "otherwise reply with exactly NO_REPLY.",
  ].join("\n");
  return { computerId, eventType, text };
}
