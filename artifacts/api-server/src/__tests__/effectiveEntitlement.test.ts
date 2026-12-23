import { describe, expect, it } from "vitest";
import {
  computeEffectivePlan,
  PLAN_INELIGIBLE,
  PAYMENT_GRACE_WINDOW_MS,
  type SubscriptionSnapshot,
} from "../lib/planLimits.js";

const HOUR = 60 * 60 * 1000;
const base: SubscriptionSnapshot = {
  plan: "starter",
  subscriptionStatus: "active",
  subscriptionPeriodEnd: null,
  cancelAtPeriodEnd: false,
  trialEndsAt: null,
  subscriptionPastDueSince: null,
  isOwner: false,
};

describe("computeEffectivePlan - status, cancellation, expiry and grace", () => {
  it("keeps the recorded plan for an active paid subscriber", () => {
    expect(computeEffectivePlan({ ...base })).toBe("starter");
  });

  it("downgrades cancelled / unpaid / incomplete_expired to ineligible", () => {
    expect(computeEffectivePlan({ ...base, subscriptionStatus: "cancelled" })).toBe(PLAN_INELIGIBLE);
    expect(computeEffectivePlan({ ...base, subscriptionStatus: "unpaid" })).toBe(PLAN_INELIGIBLE);
    expect(computeEffectivePlan({ ...base, subscriptionStatus: "incomplete_expired" })).toBe(PLAN_INELIGIBLE);
    expect(computeEffectivePlan({ ...base, subscriptionStatus: "incomplete" })).toBe(PLAN_INELIGIBLE);
    expect(computeEffectivePlan({ ...base, subscriptionStatus: "paused" })).toBe(PLAN_INELIGIBLE);
    expect(computeEffectivePlan({ ...base, subscriptionStatus: "expired" })).toBe(PLAN_INELIGIBLE);
  });

  it("honours the past_due grace window, then revokes", () => {
    const withinGrace = new Date(Date.now() - (PAYMENT_GRACE_WINDOW_MS - HOUR));
    const pastGrace = new Date(Date.now() - (PAYMENT_GRACE_WINDOW_MS + HOUR));
    expect(
      computeEffectivePlan({ ...base, subscriptionStatus: "past_due", subscriptionPastDueSince: withinGrace }),
    ).toBe("starter");
    expect(
      computeEffectivePlan({ ...base, subscriptionStatus: "past_due", subscriptionPastDueSince: pastGrace }),
    ).toBe(PLAN_INELIGIBLE);
  });

  it("keeps access for a scheduled cancellation until the period ends, then revokes", () => {
    const future = new Date(Date.now() + 24 * HOUR);
    const past = new Date(Date.now() - 24 * HOUR);
    expect(
      computeEffectivePlan({ ...base, cancelAtPeriodEnd: true, subscriptionPeriodEnd: future }),
    ).toBe("starter");
    expect(
      computeEffectivePlan({ ...base, cancelAtPeriodEnd: true, subscriptionPeriodEnd: past }),
    ).toBe(PLAN_INELIGIBLE);
  });

  it("enforces the trial boundary and preserves an in-window trial", () => {
    const future = new Date(Date.now() + 24 * HOUR);
    const past = new Date(Date.now() - 24 * HOUR);
    expect(
      computeEffectivePlan({ ...base, plan: "trial", subscriptionStatus: "trial", trialEndsAt: future }),
    ).toBe("trial");
    expect(
      computeEffectivePlan({ ...base, plan: "trial", subscriptionStatus: "trial", trialEndsAt: past }),
    ).toBe(PLAN_INELIGIBLE);
  });

  it("always entitles the platform owner and preserves legacy null-status holders", () => {
    expect(
      computeEffectivePlan({ ...base, plan: "agency", subscriptionStatus: "cancelled", isOwner: true }),
    ).toBe("agency");
    expect(computeEffectivePlan({ ...base, subscriptionStatus: null })).toBe("starter");
  });
});
