# Steady Reminders Sync (Mac)

Keeps the **Steady** list in Apple Reminders and the Steady to-do list the same, both ways: ticking off, renaming,
moving to another day, adding and deleting. It runs in the background on this Mac and syncs every minute, and a few
seconds after Reminders changes. iCloud carries the list to the iPhone and iPad, so a tick there reaches Steady too,
as long as this Mac is awake (changes made while it sleeps sync when it wakes).

- Tasks that aren't done get a reminder however old they are, and done ones from the last 7 days on. Tasks from
  imported school calendars (Canvas, D2L) stay out: they follow their own calendar.
- Today's calendar events are in the list too, at their start times (no alerts): ticking one on either side ticks it
  in Steady's to-do list ("Doing" in Steady is "not ticked" in Reminders, like a task in progress). Events change in Steady only (a reminder follows its event's name and time). The next day,
  yesterday's leave Reminders (their ticks stay in Steady). Deleting an event's reminder hides it for the rest of the
  day; it never deletes the event.
- A reminder with no day becomes a task for today. "In progress" in Steady is "not ticked" in Reminders.
- If the same thing was changed on both sides, the newer edit wins.
- It never deletes many things at once: if lots of reminders vanish together (a deleted list, an iCloud hiccup) it
  puts them back instead of deleting the tasks, and if lots of tasks vanish it leaves the reminders alone.
- It signs in to Steady as you, with Google, like the website (the public anon key and your own login; never an
  admin key). The login and sync state are in `~/Library/Application Support/Steady Reminders Sync/`, readable only by you.

## Set up

1. Supabase › Authentication › URL Configuration › Redirect URLs: add `http://127.0.0.1:47321/callback`
   (where the Google sign-in comes back to this Mac).
2. `./install.sh` (builds with the Command Line Tools; no Xcode needed)
3. `"$HOME/Applications/Steady Reminders Sync.app/Contents/MacOS/steady-reminders-sync" connect` (sign in with Google)
4. `open "$HOME/Applications/Steady Reminders Sync.app" --args allow` (macOS asks to allow Reminders)
5. `./install.sh --start` (runs in the background, also after a restart)

After changing the code, run `./install.sh` again; macOS asks to allow Reminders again for the new build (step 4).
Preview without changing anything: `steady-reminders-sync once --dry-run` (add `--day 2027-01-04` for another day).
Stop it with `./install.sh --stop`. Log: `~/Library/Logs/steady/reminders-sync.log`.

## Check

- `swift run sync-selftest`: the sync rules (both sides simulated).
- Try it on a test list with tasks from a file instead of Steady:
  `open -W --stdout /dev/stdout "$HOME/Applications/Steady Reminders Sync.app" --args once --tasks-file /tmp/tasks.json --list "Steady Test" --state /tmp/state.json`
