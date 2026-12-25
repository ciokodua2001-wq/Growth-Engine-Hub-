import { describe, it, expect } from "vitest";
import { isRelayPublishingEnabled, isRelayLivePublishEnabled, canRelayLivePublish } from "../lib/relayFeature.js";

describe("Relay publishing feature gate", () => {
  it("is off by default and for unset/falsey values", () => {
    expect(isRelayPublishingEnabled("user-1", {})).toBe(false);
    expect(isRelayPublishingEnabled("user-1", { RELAY_PUBLISHING_ENABLED: "false" })).toBe(false);
    expect(isRelayPublishingEnabled("user-1", { RELAY_PUBLISHING_ENABLED: "off" })).toBe(false);
  });
  it("supports true/all and comma-separated tester allowlists", () => {
    expect(isRelayPublishingEnabled("user-1", { RELAY_PUBLISHING_ENABLED: "true" })).toBe(true);
    const env = { RELAY_PUBLISHING_ENABLED: "user-a,user-b" };
    expect(isRelayPublishingEnabled("user-a", env)).toBe(true);
    expect(isRelayPublishingEnabled("user-c", env)).toBe(false);
    expect(isRelayPublishingEnabled(null, env)).toBe(false);
  });
  it("keeps live publication off unless explicitly enabled for a gated tester", () => {
    expect(isRelayLivePublishEnabled({})).toBe(false);
    expect(canRelayLivePublish("user-a", { RELAY_PUBLISHING_ENABLED: "true", RELAY_LIVE_PUBLISH: "true" })).toBe(true);
    expect(canRelayLivePublish("user-a", { RELAY_PUBLISHING_ENABLED: "user-b", RELAY_LIVE_PUBLISH: "true" })).toBe(false);
    expect(canRelayLivePublish("user-a", { RELAY_PUBLISHING_ENABLED: "true" })).toBe(false);
  });
});
