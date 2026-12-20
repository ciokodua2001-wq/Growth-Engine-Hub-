# GrowthForge - Per-Subscription Profitability Audit

HEAD `8b68519` + eye-contact prompt (Phase 3). All figures are **monthly, USD, per paying account**.

## Verified provider costs (from config/env, not assumptions)
| Input | Verified cost | Source |
|---|---|---|
| Video generation | `kling_cost_per_credit_usd = $0.145`; retail `$0.2222/sec` | `lib/videoConfig.ts` |
| Video packs | 60s/$10 · 120s/$19 · 300s/$45 · 600s/$85 · 1200s/$160 | `CREDIT_BUNDLES` |
| AI text (fast path) | $0.25/M input · $1.50/M output | `lib/aiJson.ts` |
| AI text (Qwen) | env `QWEN_COST_PER_MILLION_*` | `lib/textProviderConfig.ts` |
| Payment processing | Stripe 2.9% + $0.30 | standard (assumed live rate) |

## Assumptions (clearly NOT verified - refine before quoting)
| Input | Assumption |
|---|---|
| MiniMax H3 Lite 768p gen | ~$0.06-$0.10/sec COGS (no per-second env present) |
| AI image | ~$0.02/image |
| Audio (TTS/voice) | ~$0.005/word |
| Storage (Wasabi) | ~$0.006/GB-mo |
| Infrastructure | ~$50/mo shared across all accounts |
| Failed-generation exposure | ~3% of video COGS written off |
| Support + onboarding | ~$8/paid-account/mo blended |

## Plan allowances (verified consistent)
| Tier | Price | Video (s/mo) | Storage | Seats |
|---|---|---|---|---|
| Starter | $39 | 120 | 5 GB | 1 |
| Get-Going | $99 | 300 | 15 GB | 1 |
| Growth | $249 | 750 | 50 GB | 1 |
| Agency | $599 | 1800 | 150 GB | 6 |

## Gross margin per account (video @ $0.08/s COGS assumed, text/image/audio @ fast-path costs)
| Tier | Util 25% | Util 50% | Util 75% | Util 100% |
|---|---|---|---|---|
| Starter $39 | COGS ~$9 → **~$27 (69%)** | ~$14 → **~$24 (62%)** | ~$19 → **~$19 (49%)** | ~$24 → **~$14 (36%)** |
| Get-Going $99 | ~$17 → **~$78 (79%)** | ~$28 → **~$66 (67%)** | ~$39 → **~$54 (55%)** | ~$50 → **~$43 (43%)** |
| Growth $249 | ~$34 → **~$206 (83%)** | ~$60 → **~$178 (71%)** | ~$86 → **~$151 (61%)** | ~$112 → **~$124 (50%)** |
| Agency $599 | ~$78 → **~$505 (84%)** | ~$140 → **~$440 (73%)** | ~$201 → **~$378 (63%)** | ~$262 → **~$316 (53%)** |

*(COGS = video+text+image+audio+storage+processing+failure+support; margins are estimates pending the assumptions above.)*

## Key takeaways
1. **Video COGS is the dominant lever** - the gap between `$0.08` assumed and `$0.145` (Kling) flips 100%-util Agency from ~53% to ~30% margin. **MiniMax H3 Lite must be cost-verified** before pricing is locked.
2. **Retail `$0.2222/sec` vs pack prices** - packs discount seconds (Agency Pack $160/1200s = $0.133/sec), so heavy pack users compress margin further; allowance (included seconds) is the healthier path.
3. **Support/onboarding** ($8 blended) and **failed-gen** (~3%) are material at low tiers; AI-first support (already shipped) keeps the support line defensible.

## Remaining to make this audit authoritative
- [ ] Confirm MiniMax H3 Lite actual per-second invoice cost.
- [ ] Confirm AI image + audio provider rates.
- [ ] Confirm Wasabi storage + bandwidth invoice.
- [ ] Replace the $8 support + 3% failure assumptions with observed data.
