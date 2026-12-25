# Relay v0.2.12 — unchanged vendored baseline

Source: `GrowthForge-Relay-v0.2.12-Integration-Handoff.zip` → `relay-v0.2.12/`
as delivered by the owner on 2026-12-25. All 47 original files are preserved
byte-for-byte as received; no runtime state, credentials, media, tokens or vault
keys were included in the package.

Baseline verification (Node v22.24.0, clean extraction, 2026-12-25):
`node --test` → 70 tests, 69 passed, 0 failed, 1 skipped (opt-in Chromium
preview test). This copy is the reference implementation for the GrowthForge
integration and is NOT wired into the running server. The local-lab-only files
(`server.mjs` standalone entry, `public/index.html`, `lib/public-gateway.mjs`,
`lib/local-provider-setup.mjs`, setup/configure/launch scripts and `.cmd` files)
must NOT be exposed in GrowthForge — see `START-HERE.md` §3.
