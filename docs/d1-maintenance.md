# D1 maintenance window

The maintenance latch is open by default. It is persisted in the existing BackupTransferRunner Durable Object's configured-backup-runner instance. All backend requests and scheduled backup executions acquire persistent tickets before D1 initialization; static assets are unaffected. The internal backup job lease is included in the drain check even if its expiry has passed. A canceled request may leave an unresolved ticket: do not assume expiry, delete tickets, or force cutover. A closed gate with outstanding work must be treated as a blocker until the actual execution outcome is known.

Only an active administrator with a valid existing NodeWarden bearer session can use these endpoints. Use an existing authenticated session and keep credentials in your trusted client; do not paste tokens into logs, commands, or chats.

- GET `/api/admin/maintenance` returns `closed`, `activeRequests`, `backupActive`, and `idle`.
- POST `/api/admin/maintenance/close` stops new backend/cron work and new configured backup/restore jobs.
- POST `/api/admin/maintenance/open` reopens admissions without removing evidence of unresolved work.

The status path does not run D1 initialization or the normal rate-limit writer; existing bearer verification reads D1, so obtain its final idle result before exporting and avoid sending it during transfer. Use a session whose lifetime exceeds the bounded maintenance interval; if the session expires, do not blindly roll back to an old DB after new writes. The operator may have to use the pinned release/DB recovery path under Cloudflare administration.

## Migration procedure

1. Deploy this exact reviewed release with the current DB, all existing secrets, R2 and DO bindings unchanged and the latch open. Record the Git commit, successful build and exact active Worker version. Do not assume an earlier ungated release has stopped executing after a new deployment. Verify its requests/cron/jobs fully drained using authoritative runtime evidence before relying on the gate. Disable automatic builds during migration, pause the scheduler, and ensure all versions/preview URLs and internal clients cannot bypass the active gate. If any writer cannot be fenced, abort before export.
2. Close using an administrator session. Wait for `closed: true`, `activeRequests: 0`, `backupActive: false`, `idle: true`. A timeout or expired backup lease is not evidence of idle.
3. Transfer privately using the authorized D1 tools. Preserve schemas, rows, foreign keys, and identity/attachment/DO bindings. Validate exact content, integrity and row counts privately. Keep original database intact.
4. Deploy a version changing only DB to the verified target. Keep maintenance closed and verify the target binding/region and expected exact Worker release. Update canonical deploy configuration before restoring auto-builds.
5. Reopen after verifying target state, then resume cron/builds and test actual user session behavior. Before any target writes, rollback to the verified source binding is possible; after target writes, freeze and reverse-sync deliberately rather than blindly reverting.

All database values, bearer tokens, backup keys, and exported files are sensitive and must stay out of CI output and chats.
