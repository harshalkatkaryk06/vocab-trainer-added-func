# Payment data foundation

NeonDB (Postgres) stores payment data only: transactions, refunds, webhook
events, payment audit records, and reconciliation runs. MongoDB remains the
source of truth for users, plans, subscriptions, vocabulary, quizzes, and
progress. IDs that refer to MongoDB documents are stored as text in Postgres;
there are no cross-database foreign keys. The existing Postgres column
`amount_minor_units` stores integer paise for INR; the name is retained to
match application queries and the historical migration.

## Connections and migrations

- The running backend uses `NEON_DATABASE_URL`, the pooled Neon connection URL.
- Versioned migrations use `NEON_DATABASE_URL_DIRECT`, the direct, non-pooled
  URL. Migrations are reviewed SQL files under `backend/migrations/` and run
  with `npm run migrate` from `backend/`.
- SSL is required by the Postgres pool. The runtime pool is capped at five
  connections per backend process. Only transient, idempotent `SELECT`
  statements are retried; writes are never retried automatically.
- A pool connection timeout bounds waits during a Neon cold start. The request
  may fail during startup and should be retried by the caller; payment writes
  must not be retried without an idempotency key or unique constraint.
- Postgres CHECK constraints cannot enforce a sum across refund rows. Refund
  creation must lock the parent transaction and check cumulative amounts in
  the payment service before inserting a refund.

## MongoDB data copy and cutover

Run `npm run migrate:payments:dry-run` first, inspect source duplicates,
missing/invalid fields, amount issues, destination conflicts, and amount
mismatches, then run `npm run migrate:payments` only against the intended Neon
branch. The script copies existing MongoDB payment
records and verifies row counts and total amounts; it never deletes MongoDB
records. Re-running it verifies already-copied rows by `source_mongo_id`.

For the Phase 2 MongoDB work, `npm run payment:activation-index` is a read-only
duplicate check by default. Only after reviewing a clean report should the
partial unique index be created with `npm run payment:activation-index -- --apply`.
Plan price conversion is similarly dry-run by default with
`npm run migrate:plan-prices`. It preserves display prices and proposes an
integer `priceMinorUnits` value; `--apply` is required to write, and plans that
need rounding additionally require `--accept-rounding` after review.

The current sample paid plan is USD 9.99, so its 100-based minor-unit value is
999 cents. The implementation preserves the plan's displayed price and
currency; it does not silently convert existing USD prices into INR paise.

Payment status transitions are conditional: `created` may become `paid` or
`failed`, and verified captured payments may recover `failed` to `paid`. A
`payment.failed` event cannot regress a paid transaction. Neon commits `paid`
before MongoDB subscription activation; activation uses the Razorpay payment ID
as its unique reference and records `pending`, `activated`, or `failed` back in
Neon for safe retry.

Refund initiation reserves a pending Neon row while holding the payment row
`FOR UPDATE`, checks pending and processed refunds against the captured amount,
and uses a stable request idempotency key before calling Razorpay. Uncertain
gateway outcomes remain pending for reconciliation instead of being retried
automatically. Refund webhooks finalize each refund; only the cumulative
processed amount can move a transaction to `refunded`. Dispute webhook events
are recorded idempotently in `payment_audit_log`.

Run reconciliation with `npm run payments:reconcile` from `backend/` on a
scheduled worker using the matching MongoDB and pooled Neon environment
variables. The job checks older `created`/`failed` orders and paid transactions
whose subscription activation is pending or failed. It uses Razorpay read
endpoints only, repairs only a uniquely matched captured payment, and records
unresolved discrepancies for operator review.

Use a direct cutover for new payment writes after the initial copy and
verification. Avoid dual-writing: MongoDB and Postgres cannot commit
atomically, so dual-writing can create two conflicting payment histories.
Keep MongoDB records as a read-only historical backup during cutover. Rollback
means disabling payment operations and restoring the prior application
revision; do not copy new Postgres writes back to MongoDB without a separately
reviewed reconciliation procedure.

## Environment branches

Use separate Neon branches and credentials for development, automated tests,
and production. Development and test environments must never use the
production branch. Apply migrations and database tests to a disposable test
branch or local Postgres instance. Production branch selection, region, compute
settings, backups, and restore retention must be confirmed by an operator.

## Open deployment decisions

Confirm the Razorpay webhook URL and subscribed events, test/live key pairing
for each environment, HTTPS enforcement, key rotation, and settlement
reconciliation against live records. Confirm the Neon plan, region, compute and
scale-to-zero settings, backup and point-in-time restore retention, and the
Neon branch assigned to each environment. These values are not inferred here.
