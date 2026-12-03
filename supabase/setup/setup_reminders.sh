#!/usr/bin/env bash
# Turns on reminders (push notifications) for a Supabase project, once, after the migration
# 20261204120000_reminders.sql is applied:
#   1. the send-reminders Edge Function's secrets (push keys, scheduler secret) from supabase/.env.reminders
#   2. deploys send-reminders
#   3. turns on Supabase's scheduler (pg_cron) and HTTP calls (pg_net), stores the scheduler secret in
#      private.app_secrets, and checks for due reminders every 5 minutes
# No secret is written into git or into the scheduled job's text: the job reads it from private.app_secrets.
#
#   bash supabase/setup/setup_reminders.sh <project ref>
# It changes the live project without asking again (--yes): run it only when you mean to.
# Needs a logged-in Supabase CLI (npx supabase login) and supabase/.env.reminders (VAPID_PUBLIC_KEY,
# VAPID_PRIVATE_KEY, VAPID_SUBJECT, CRON_SECRET; make keys with: npx web-push generate-vapid-keys).
set -euo pipefail
REF="${1:?usage: setup_reminders.sh <project ref>}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
ENV="$HERE/.env.reminders"
[ -f "$ENV" ] || { echo "Missing $ENV (push keys and scheduler secret)"; exit 1; }
SECRET="$(sed -n 's/^CRON_SECRET=//p' "$ENV")"
[ "${#SECRET}" -ge 32 ] || { echo "CRON_SECRET in $ENV must be at least 32 characters"; exit 1; }
cd "$HERE/.."

echo "1/3 Function secrets"
npx --yes supabase secrets set --project-ref "$REF" --env-file "$ENV" --yes < /dev/null

echo "2/3 Deploying send-reminders"
npx --yes supabase functions deploy send-reminders --no-verify-jwt --project-ref "$REF" --use-api --yes < /dev/null

echo "3/3 The 5-minute schedule"
SQL="$(mktemp)"
trap 'rm -f "$SQL"' EXIT
cat > "$SQL" << SQLEOF
create extension if not exists pg_cron;
create extension if not exists pg_net;
insert into private.app_secrets (name, value) values ('reminders', '$SECRET')
  on conflict (name) do update set value = excluded.value;
select cron.unschedule('steady-reminders') where exists (select 1 from cron.job where jobname = 'steady-reminders');
select cron.schedule('steady-reminders', '*/5 * * * *', \$job\$
  select net.http_post(
    url := 'https://$REF.supabase.co/functions/v1/send-reminders',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-secret', (select value from private.app_secrets where name = 'reminders')),
    body := jsonb_build_object('reminders', due.r),
    timeout_milliseconds := 20000
  ) from (select public.collect_reminders() as r) due where jsonb_array_length(due.r) > 0
\$job\$);
SQLEOF
npx --yes supabase db query --remote="$REF" -f "$SQL" --yes < /dev/null
echo "Reminders are on. Each device turns them on in Settings › Reminders."
