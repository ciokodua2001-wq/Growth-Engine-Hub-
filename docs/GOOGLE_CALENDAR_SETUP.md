# GrowthForge - Google Calendar & Meet: Owner Configuration

This is the exact configuration required from the owner to connect the
dedicated onboarding Google Account (`onboarding@usegrowthforge.com`).

## 1. Google Cloud project + OAuth consent screen
1. In Google Cloud Console, create (or select) the project used for GrowthForge onboarding.
2. **APIs & Services → Library** → enable:
   - `Google Calendar API`
3. **APIs & Services → OAuth consent screen**:
   - User type: **External** (or Internal if you have a Workspace org - External is fine).
   - App name: `GrowthForge Onboarding`
   - User support email: `owner-alias-D [redacted]`
   - Developer contact: `owner-alias-D [redacted]`
   - Add scope (sensitive): `https://www.googleapis.com/auth/calendar`
   - **Publish** the app (or keep in Testing and add `onboarding@usegrowthforge.com` as a test user).
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**
   - Name: `GrowthForge Onboarding Calendar`
   - **Authorized redirect URIs** - add exactly:

   ```
   https://dev.usegrowthforge.com/api/admin/google-calendar/callback
   ```

   (For a production domain later, also add the prod equivalent
   `https://<prod-domain>/api/admin/google-calendar/callback`.)

5. Note the resulting **Client ID** and **Client secret**; provide them to the platform
   (they are stored server-side only).

## 2. Environment variables (server-side only, never in frontend)
Add to the DEV `.env` (and prod later):

```
GOOGLE_CALENDAR_CLIENT_ID="<client-id>.apps.googleusercontent.com"
GOOGLE_CALENDAR_CLIENT_SECRET="<client-secret>"
GOOGLE_CALENDAR_REDIRECT_URI="https://dev.usegrowthforge.com/api/admin/google-calendar/callback"
CALENDAR_TOKEN_ENCRYPTION_KEY="<32-byte random string, e.g. openssl rand -base64 32>"
```

`CALENDAR_TOKEN_ENCRYPTION_KEY` encrypts the OAuth refresh/access tokens at rest
(AES-256-GCM). Without it, DEV uses a development-only fallback key - **set it in
production before connecting**.

## 3. Connect in the admin
1. Sign in as the platform owner/admin → **Admin → Concierge**.
2. Click **Connect Google Calendar**.
3. Sign in as `onboarding@usegrowthforge.com` (do NOT use a customer account).
4. Approve the Calendar scope. GrowthForge stores only the calendar connection;
   customers never connect their personal Google Calendar.
5. The dashboard then shows **CONNECTED** with the account email + last sync.

## 4. Behaviour once connected
- Real-time free/busy availability checks (blocks the owner's busy slots).
- Each confirmed appointment creates a calendar event with a **unique Google Meet
  link** + auto calendar invitation + reminders.
- Cancellation/rescheduling deletes or moves the Google event.
- Tokens auto-refresh; expired/unavailable credentials surface a visible
  **action_required** admin alert rather than silently failing.
- Until connected, onboarding falls back to a **manual-confirmation** workflow
  (no fabricated meeting URLs).

## 5. Security notes
- Administrator-only authorization (role-gated, `requireAdmin`).
- Independent from customer Google sign-in (Better Auth `GOOGLE_CLIENT_ID`).
- Refresh tokens are AES-256-GCM encrypted in `google_calendar_connections`; never
  logged or returned via API.
- No recording/transcription enabled; meeting links are never listed publicly.
