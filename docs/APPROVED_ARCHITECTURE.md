# Approved Architecture — GrowthForge (2026-12-22)

## Trial Text
- Primary: WaveSpeed Qwen 3.7 Flash
- Fallback: Disabled (fail-closed)
- Future paid primary: WaveSpeed Qwen 3.7 Flash (pending benchmarking)
- Paid fallback: Gemini (existing configuration)

## Social Image
- Provider: WaveSpeed `wavespeed-ai/flux-schnell`
- Base URL: https://api.wavespeed.ai/api/v3
- Unit cost: $0.003
- Request: size, num_images:1, output_format:jpeg
- No fal.ai fallback permitted

## Creative Image Studio
- Existing Google Gemini image configuration (no change)

## Video / Audio
- Preserve previously approved providers (no change)

## Financial Thresholds (seven-day trial)
- Target: $0.09
- Soft restriction: $0.11
- Hard ceiling: $0.14
- All billable operations share the cumulative budget
- Exact-once recording for WaveSpeed images via migration 0020

## Database
- Supabase (intentional, per docs/deployment.md)
- One project for dev + prod until real customer data requires isolation

## Deployment
- Original: AWS Lightsail (ca-central-1), /home/ubuntu/dev/app, systemd growthforge-dev-api
- Current working host (ip-172-26-2-131) is shared Strap Bank infrastructure — not the authorized DEV box
