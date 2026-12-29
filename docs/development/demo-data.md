# Demo data

`scripts/demo-seed.ts` fills a Pin workspace with clearly synthetic demo data so other people can try the product. It goes through the server's own routes (in-process), so password confirmation, the approval rules and the Trail all apply. Only two things bypass the API, because no API exists: creating the `pia` and `lena` users (the Trail records this as `demo.users-seeded`), and one notifier pass at the end.

Everything that runs uses the `test` model route. The script never makes a paid request and never contacts a model provider.

## What gets seeded

- Users: the bootstrap `admin`, `employee` and `reviewer`, plus `pia` (privacy duty) and `lena` (legal duty). All share the target's `PIN_BOOTSTRAP_PASSWORD`. The script prints usernames only.
- One team, "Quality Assurance (demo)", with the employee as primary member and a USD 1.50 cap.
- Approved model routes in the workspace policy: `test`; `deepseek` only when a non-empty `PIN_DEEPSEEK_KEY_FILE` exists; `local` only when `PIN_LOCAL_*` was set and the route is approved. Export `PIN_LOCAL_ENDPOINT`, `PIN_LOCAL_MODEL` and `PIN_LOCAL_APPROVED=1` before a reset if you want `local` approved.
- A use case, "Synthetic SOP review and deviation summaries", with a 1825-day retention period and a complete Annex 22 record, qualified on the `test` route (frozen test set, passing run by the admin, results reviewed by the reviewer) and then approved by the reviewer as version 2. See [use-case qualification](../architecture/use-case-qualification.md).
- The retention policy defaults saved as version 1.
- A privacy glossary: "Project Falcon" (block), "SYN-COMPOUND-42" (mask) and "Orion Pharma account" (warn).
- Agents: "SOP reviewer" and "Deviation summariser" approved; "Training-gap checker" waiting for approval.
- Schedules on the test model: a weekly one that is active and a weekday one that is paused.
- Three synthetic documents in `deploy/demo-fixtures/` (SOP-101, SOP-215, TRN-204; TRN-204 deliberately lacks a references section).
- One finished chat, one documents run whose proposal waits for review, and one documents run whose proposal the reviewer approved.
- Notifications for the reviewer and others, created by the real notification rules from those events.

Seeding refuses a workspace that already has agents. Use `--reset` for a fresh start.

## Local Mac database

```sh
sh deploy/local-dev-db.sh                 # database on 127.0.0.1:55433, creates secrets/local.env and the local KEK if missing
npm run demo:seed                         # seed an empty database
npm run demo:reset -- --yes-reset-demo pin   # drop, recreate, migrate and seed
```

Stop the local Pin server before a reset. The test route is visible in the app only when the server runs with `PIN_ENABLE_TEST_PROVIDER=1`; without it the seeded schedules would fail visibly when they fire.

## Reset safeguards

`--reset` is destructive: it drops and recreates the database and empties the artifact directory. It prints what it will destroy first, and it refuses unless all of these hold:

1. `--yes-reset-demo <database-name>` matches the target database name exactly.
2. The target is the local Mac demo database, or `PIN_DEMO_RESET_ALLOWED=1` is set. A tunnel or any other host always needs the opt-in.
3. The content KEK file exists and is 32 bytes. The seed and the reset both refuse without it.

Credentials come from the target's env file or environment, never from arguments. Nothing secret is printed.

The KEK is kept across a reset. Content keys live in the database, so after a reset the old chat content is permanently unreadable; that is the point of a reset. Take a backup first if the old data matters (see the runbook).

**Signed anchors and a reset.** Trail anchors are exported outside the database on purpose, so they survive a reset; against them the new chain would read as a rewrite of history, which is exactly what anchoring must detect. A confirmed container reset therefore moves the old export to `retired/anchors-before-reset-<UTC>.jsonl` in the anchors volume (kept, never deleted) and anchoring starts over with the new chain. Copy the retired file off-host with the next backup if the old demo history matters.

## The VPS

Run these from the workspace on the Mac. Do not run them against the VPS unless you mean to destroy the demo data there.

1. Back up: `./deploy/backup.sh`
2. Deploy so the VPS has the seed script and the `demo` service: `./deploy/deploy-private.sh`
3. Stop the app so nothing holds the database, then reset and seed inside a one-off container on the VPS. The container has the artifact volume, the KEK and the bootstrap password, so every artifact lands on the VPS:

   ```sh
   ssh "$PIN_SSH_TARGET" 'cd /opt/pin-private && docker compose --env-file secrets/deploy.env -f deploy/compose.yml stop app'
   ssh "$PIN_SSH_TARGET" 'cd /opt/pin-private && docker compose --env-file secrets/deploy.env -f deploy/compose.yml build demo && docker compose --env-file secrets/deploy.env -f deploy/compose.yml run --rm -e PIN_DEMO_RESET_ALLOWED=1 demo --reset --yes-reset-demo pin'
   ssh "$PIN_SSH_TARGET" 'cd /opt/pin-private && docker compose --env-file secrets/deploy.env -f deploy/compose.yml up -d app'
   ```

4. Health check: open `ssh -N -L 3300:127.0.0.1:3300 "$PIN_SSH_TARGET"`, then `curl -s http://localhost:3300/health`. It should report `status: ok`. Sign in as one of the printed usernames.

Alternative through the Postgres tunnel (`ssh -N -L 55432:127.0.0.1:55432 "$PIN_SSH_TARGET"`): `PIN_DEMO_RESET_ALLOWED=1 npm run demo:reset -- --target tunnel --yes-reset-demo pin`. The database part works, but the script writes artifacts to `var/demo-tunnel-artifacts` on the Mac, not to the VPS volume, so proposal and evidence bytes would be missing on the VPS. Prefer the container route.

The VPS app sets `PIN_ENABLE_TEST_PROVIDER=1`, so testers can pick the free, labelled test route (a synthetic stream, no inference) and the seeded agents and schedules can run without touching the USD 5 DeepSeek allowance. The private DGX route is re-seeded **unapproved** after a reset; it is approved only when `PIN_LOCAL_APPROVED=1`, which the VPS never sets.
