/**
 * Authoritative GrowthForge support knowledge - used as the AI support agent's
 * knowledge base when the administrator-editable `support_knowledge_base` row is
 * empty. All prices/allowances mirror the application's single source of truth
 * (subscription-plans.ts, videoConfig.ts CREDIT_BUNDLES, storageAccounting.ts).
 * Do NOT hand-edit prices here; update the config and keep this in sync.
 */
export const DEFAULT_SUPPORT_KNOWLEDGE = `# GrowthForge Help Centre

## Subscription plans (USD/month)
- Starter: $39 - 120 video seconds, 5 GB storage
- Get-Going: $99 - 300 video seconds, 15 GB storage
- Growth: $249 - 750 video seconds, 50 GB storage
- Agency: $599 - 1,800 video seconds, 150 GB storage

## Free trial
- Free to start; no credit card required.
- Trial has lifetime limits on AI content, image generation and promotional videos.
- Trial AI copy is served by WaveSpeed (qwen/qwen3.7-flash) and is billed against a shared trial AI budget, not Google.
- Soft notice around $0.11 of trial AI spend; generation stops at $0.14. Upgrade to keep generating.
- Duplicate submissions of the same request return the original result and are not charged twice.
- Upgrade to a paid plan to remove trial limits and unlock more.

## Campaign Builder
- Paid plans can generate a multi-channel campaign (social, email, ads) in one action.
- Interrupted builds do not consume allowances; completed builds persist all channel content together.
- Retrying the same campaign request after success returns the saved result.

## Video generation
- Choose 15, 30, 45 or 60-second commercials.
- Each render consumes generation seconds from your monthly allowance.
- Monthly seconds renew on your billing cycle (not the calendar month).
- Purchased video time never expires and is used after your included monthly seconds.

## Additional video time packs (one-time purchase)
- Quick Boost: 60 seconds - $10
- Starter Boost: 120 seconds - $19 (save 5%)
- Creator Pack: 300 seconds - $45 (save 10%)
- Business Pack: 600 seconds - $85 (save 15%)
- Agency Pack: 1,200 seconds - $160 (save 20%)

## AI image generation, content and SEO
- Paid plans include monthly allowances for AI images, blog posts, social posts, customer personas, marketing strategies and website reviews.
- Allowances renew each billing cycle.

## Campaign Builder and social scheduling
- Create campaigns and schedule posts to Facebook and Instagram.
- Some platforms are reminder-only; publishing requires a connected account.

## Billing, cancellation and refunds
- Subscriptions can be upgraded or cancelled in Settings.
- Cancellation stops future billing; access continues until the end of the paid period.

## Upgrading mid-cycle (how the charge is worked out)
- When you upgrade, your existing subscription is changed - you never end up with a
  second subscription or a second monthly charge.
- You are credited for the unused time on your current plan and charged only for
  the remaining part of the new plan. If half of your billing period is left, you
  pay about half the price difference today.
- The amount due today is calculated by our payment provider from your real
  billing dates and shown in full before you confirm. Nothing is charged until you
  press Confirm Upgrade.
- Your new plan's FEATURES (Commercial Video Studio, white-label reports, advanced
  analytics, more storage and seats) unlock immediately once payment is confirmed.
- Your monthly INCLUDED allowances increase in proportion to the time left in the
  billing period, so you get the extra capacity you paid for without receiving a
  whole extra month's allowance for a part-month payment.
- Your full new monthly allowances begin at your next regular renewal, and the
  regular monthly price applies from that renewal.
- Upgrading several times in the same period adds each increment on top of the
  last - your remaining allowances are never reset or reduced by an upgrade.
- Capacity-based limits such as storage, active projects, brands, connected
  accounts and team seats switch to the new plan's limit immediately.

## Purchased video time and blueprints
- Video time and AI blueprints you bought (Quick Boost, Starter Boost, Creator
  Pack, Business Pack, Agency Pack) are completely separate from your plan.
- Upgrading, downgrading or cancelling never deletes, reduces or reclassifies
  purchased credits. They stay in your wallet and carry forward.
- Included monthly capacity is always used before purchased capacity.

## Downgrades
- A downgrade takes effect at the end of your current paid billing period. You
  keep your current plan and its allowances until then, and there is no mid-period
  refund.
- You can withdraw a scheduled downgrade before it takes effect.
- If you are over the lower plan's limits when the downgrade takes effect, nothing
  is deleted - you keep your files, projects and content. You simply cannot add
  more until you are back within the limit.

## Failed and pending payments
- If an upgrade payment is declined, nothing changes: you are not charged and you
  keep your current plan.
- If your bank asks for extra verification (for example 3D Secure), your new
  features unlock automatically once the payment completes. You may see
  "We're confirming your subscription" in the meantime.
- A failed renewal does not grant a free month of allowances; your plan follows the
  standard payment grace period.
- Refund requests are reviewed by a human - open a ticket to request one.

## Personal onboarding
- Growth and Agency plans include complimentary personal setup assistance.
- Request personal onboarding from Help & Support.

## White-label reports
- Growth and Agency customers can customise branding (logo, name, colours, contact details) for their reports.

## Privacy and security
- Never share your password. GrowthForge support will never ask for it.
- Report suspected unauthorised access immediately.`;
