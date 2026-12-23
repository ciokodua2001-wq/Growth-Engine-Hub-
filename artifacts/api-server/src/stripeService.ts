import { stripeStorage } from "./stripeStorage.js";
import { getUncachableStripeClient } from "./stripeClient.js";

export class StripeService {
  async findOrCreateCustomer(userId: string, email: string): Promise<string> {
    const user = await stripeStorage.getUser(userId);
    if (user?.stripeCustomerId) return user.stripeCustomerId;

    const stripe = await getUncachableStripeClient();
    const customer = await stripe.customers.create({ email, metadata: { userId } });
    await stripeStorage.updateUserStripeInfo(userId, { stripeCustomerId: customer.id });
    return customer.id;
  }

  async createCheckoutSession(
    customerId: string,
    priceId: string,
    successUrl: string,
    cancelUrl: string,
    metadata?: Record<string, string>,
    idempotencyKey?: string,
  ) {
    const stripe = await getUncachableStripeClient();
    return stripe.checkout.sessions.create(
      {
        customer: customerId,
        payment_method_types: ["card"],
        line_items: [{ price: priceId, quantity: 1 }],
        mode: "subscription",
        // Carried on both the session and the resulting subscription so the
        // post-checkout verification and webhook can identify the intended plan.
        ...(metadata ? { metadata, subscription_data: { metadata } } : {}),
        success_url: successUrl,
        cancel_url: cancelUrl,
      },
      // Repeated clicks / retries replay the same session instead of creating a
      // second subscription.
      idempotencyKey ? { idempotencyKey } : undefined,
    );
  }

  async createPortalSession(customerId: string, returnUrl: string) {
    const stripe = await getUncachableStripeClient();
    return stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
  }
}

export const stripeService = new StripeService();
