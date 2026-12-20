import { describe, it, expect } from "vitest";
import fixtures from "../fixtures/inbound.synthetic.json";
import { InboundMessage, Intent, Config } from "../src/contracts";

describe("contracts", () => {
  it("accepts synthetic inbound fixtures", () => {
    for (const f of fixtures) expect(InboundMessage.safeParse(f).success).toBe(true);
  });
  it("rejects over-long inbound text", () => {
    expect(InboundMessage.safeParse({ ...fixtures[0], text: "x".repeat(1501) }).success).toBe(false);
  });
  it("validates intents and config defaults", () => {
    expect(Intent.safeParse({ type: "event", title: "Dinner", date: "2027-01-07", time: "19:00" }).success).toBe(true);
    const c = Config.parse({});
    expect(c.aiEnabled).toBe(false);
    expect(c.modelTokensLifetime).toBe(0);
  });
});
