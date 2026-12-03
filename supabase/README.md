# Supabase: database, Edge Function and sign-in

- `migrations/`: the database schema, applied in order. Never edit an applied one; add a new file.
- `functions/calendar-feed/`: the Edge Function behind each user's private calendar link.
- `tests/`: runs every migration in a throwaway Postgres (PGlite) with Supabase's roles, and tests the calendar
  link's `.ics` file against an independent iCalendar parser. No Docker, no live database:

  ```bash
  cd supabase/tests && npm install && npm test
  ```

## Sign in with Google and the calendar link (Nov 16, 2026)

Migration `20261116120000_google_sign_in_and_calendar_link.sql`:

- Google sign-ups get their profile name from Google (`given_name` / `family_name`, or the full name).
- `calendar_feeds`: one secret link per user. The database makes the 64-character token; a user can read and
  delete their own row and can't choose a token.
- `calendar_feed(token)`: returns one user's events and tasks for a valid token, and nothing else (no journal,
  profile or suggestions). Only the public `anon` role may call it: the Edge Function uses it, with no admin key.

The website: "Continue with Google" on log-in and sign-up, and Settings › Calendar apps (connect or disconnect
Google; create, copy, renew or turn off the calendar link, with Add to Apple Calendar / Google Calendar buttons).
The link is one-way: Steady's events and due dates show in the person's calendar app, read-only.

### One-time setup

1. **Google Cloud Console** (console.cloud.google.com), a project for Steady:
   - APIs & Services › OAuth consent screen: External; app name Steady Planner; your email. Scopes: only the
     basic ones (email, profile, openid), so Google needs no review. While it's in Testing, add the team as test
     users, or publish it.
   - Credentials › Create credentials › OAuth client ID › Web application.
     Authorized JavaScript origins: `https://diggy-db.github.io` and `http://localhost:5173`.
     Authorized redirect URI: `https://<project ref>.supabase.co/auth/v1/callback`.
     Keep the client ID and client secret.
2. **Supabase dashboard** for the project:
   - Authentication › Sign In / Providers › Google: turn it on and paste the client ID and secret.
   - Authentication › URL Configuration: Site URL `https://diggy-db.github.io/steady/`; Redirect URLs
     `https://diggy-db.github.io/steady/` and `http://localhost:5173/`.
   - Authentication › Sign In / Providers (or Settings): turn on **Allow manual linking**, for Connect Google in Settings.
3. **The migration**: run the SQL file in the dashboard's SQL Editor (or `npx supabase db push` from a linked checkout).
4. **The Edge Function** (from the repository root):

   ```bash
   npx supabase login
   npx supabase functions deploy calendar-feed --no-verify-jwt --project-ref <project ref>
   ```

   `--no-verify-jwt` because calendar apps can't send a login token: the function checks the link's own token.
   Supabase gives the function `SUPABASE_URL` and `SUPABASE_ANON_KEY` itself; nothing else to set.

Check it: in Settings, create a calendar link and open it in a browser. It downloads `steady-planner.ics`.
A wrong token answers 404.

## Importing other calendars (Nov 18, 2026)

Migration `20261118120000_calendar_imports.sql` (apply it after the Nov 16 one):

- `calendar_imports`: the calendars a person imports (name, private `https://` address, when it last worked or why
  not). Own rows only; signed-out visitors get nothing.
- `calendar_events.import_id` / `external_id`: which import an event came from, and its id there. The foreign key
  includes `user_id`, so nobody can attach events to someone else's import. Removing an import removes its events.
- `calendar_feed` now leaves imported events out, so a Google Calendar that is both imported into Steady and
  subscribed to Steady's link doesn't show them twice.

The AI server does the downloading (`ai/src/ai/calendar_import.py`, `POST /calendars` and `POST /calendars/sync`):
https only, public internet addresses only, at most 10 MB. It copies each timed event from a week ago to about four
months ahead as a fixed event, in the person's time zone; all-day and cancelled events are skipped. The website
(Settings › Calendar apps › Import a calendar) syncs, at most hourly, when the app opens. Nothing is written back.

## Reminders: push notifications (Dec 3, 2026)

Migration `20261204120000_reminders.sql`, the Edge Function `functions/send-reminders/`, and a one-time setup:

- Each device turns reminders on in Settings › Reminders (`push_subscriptions`); each person picks how long before an
  event, and the hour for tomorrow's tasks (`reminder_settings`). iPhones need Steady on the Home Screen first.
- Every 5 minutes Supabase's scheduler runs `collect_reminders()` (events starting soon, weekly classes included, and
  tomorrow's open tasks; each reminder once, tracked in `private.sent_reminders`) and posts the result to
  `send-reminders` with a shared secret. The function sends them with the VAPID keys and reports devices that are gone
  through `push_failed(secret, endpoints)`. It reads no database and needs no admin key.
- Setup: put the push keys and the scheduler secret in `supabase/.env.reminders` (not in git), then
  `bash supabase/setup/setup_reminders.sh <project ref>`. The website needs the public key as `VITE_VAPID_PUBLIC_KEY`
  (Front-end/.env.local, and a GitHub variable for the published site).
- Tests: `supabase/tests` checks the reminder logic in PGlite and sends a real encrypted push to a local push service
  (`test_reminders.mjs`); `Front-end/e2e/` tests the service worker and the Settings card.

## Study groups (Dec 5, 2026)

Migration `20261205120000_study_groups.sql` (after the reminders one; no other setup). The website's page is
`#/groups` (the people icon in the header); an invite link is `#/groups?join=<code>`.

- `study_groups` (name, secret 12-character invite code), `group_members` (shown name, owner or member, `share_busy`)
  and `group_sessions` (a session's start and end as moments in time, and a place). Members see their groups, each
  other's shown names and the sessions; nobody else sees anything. Joining is `join_group(code)` only, at most 30 people
  per group and 20 groups per person; the owner can rename the group, make a new invite code (`reset_invite_code`),
  remove people and delete the group.
- **Privacy.** `group_free_times(group, minutes, days, from, until)` works out, inside the database, when every counted
  member is free, and returns only those stretches, in the asker's time zone. Counted: members with `share_busy` on
  (the default; each person's own choice) and the asker. Event names and times never leave their owner's calendar.
- **Sessions on calendars.** `save_group_session(...)` plans or changes a session from a day and times in the planner's
  time zone. "I'm going" (`join_group_session`) puts a fixed copy on the person's own calendar
  (`calendar_events.group_session_id`), in their time zone, so the AI plans around it. Changes follow to every copy;
  cancelling a session not over yet, or leaving the group, takes the coming copies off; past ones stay. A trigger stops
  anyone linking their own event to a session outside their groups. `group_going(group)` lists who's going.
- The owner leaving hands the group to whoever joined first; the last one out closes it (account deletion too).
- New sessions are announced by push to the group's other members who have reminders on (`collect_reminders()` is
  replaced here). Repeating events are now read the same way everywhere in the database (`event_happens_on`): every
  day, every other week (`INTERVAL`), `COUNT`, `UNTIL` and the app's `X-SKIP`, like the website and the AI.
- Tests: `supabase/tests/test_migration.mjs` (free times across three time zones, privacy, copies, leaving, push
  announcements); `Front-end/e2e/groups.mjs` (the page, invite links signed in and out, a phone's width).

### Limits

- The calendar link is one-way and read-only. Apple Calendar refreshes a subscription as often as hourly; Google Calendar every 12-24
  hours, on its own schedule.
- Imports are one-way too (their calendar → Steady) and only as fresh as the last sync, which needs the AI server.
- Apple Reminders and Apple's Journal app have no web API; Google Calendar two-way sync and Google Tasks are later
  steps (they need a decision on storing Google tokens).
- Anyone with a link can read that person's events and due dates. Make a new link to cut off an old one.
