# La Profumoteca Sync backend v2
Shopify read-only preparation, SQLite storage, accounting reference reconciliation.
Klara write integration is intentionally DISABLED; both former send endpoints
return 409. No real accounting entries are created.
 
## Requirements
Node 22.13+ (Node 24 in Docker), Shopify credentials for the existing store,
a private persistent dataset mounted at `/data`, and a random access token of
at least 32 characters. Run one backend replica.
 
`npm test` uses mock Shopify data and temporary SQLite databases. `npm start`
uses local env variables; production requires DATA_DIR. Docker deployment and
migration instructions are in the frontend repository's TRUE-NAS.md.
 
## Reconciliation basis
All amounts stored as integer CHF cents. Only configured online order sources
(default `web`, not Shopify POS) on completed Europe/Zurich order-creation days;
paid orders and original totals including discounts/shipping and actual tax.
Gift-card sales separated after line discount allocations. Changed/refunded
orders are flagged, not silently considered reconciled. This is not a Shopify
payout or transaction-date report, and separate refund activity, cancellations,
gift-card redemptions and tax/accounting conventions must be verified before
Klara posting is implemented. Older orders require read_all_orders.
 
## Durable storage
SQLite WAL, synchronous FULL, single transaction for each day/CSV import;
unique day and booking key. Exact duplicate Klara references are idempotent.
Audit stores prior and new values. A unique booking reservation table exists
as groundwork for phase 1; actual external exactly-once behavior requires
Klara's confirmed idempotency/booking IDs and recovery handling.
 
All API endpoints except / and /health require the access token.
Automatic daily preparation begins at 02:15 Europe/Zurich. The cursor is
stored in SQLite; failed days are retried and after downtime processed in
bounded batches. Historical jobs persist progress, pause on errors, and
resume with the same dates. No jobs write to Klara.
