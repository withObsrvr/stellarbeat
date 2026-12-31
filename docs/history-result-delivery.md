# History result delivery

## Release sequence

1. Apply the TypeORM migration `1790600000000-history-scanner-error` before accepting new scanner faults. It adds SCANNER_ERROR to the PostgreSQL error category enum. The rollback deliberately fails if records still reference that value. Keep the enum on an application rollback until those records have been addressed. Historical OTHER rows cannot be reliably reclassified.
2. Deploy the coordinator and network scanner with the shared projection, then the website and history workers. Mixed versions can temporarily show stale flags. A pre-fix cursor that skipped a finding requires a fresh check of the affected range. Existing reports cannot recover discarded findings.
3. Inspect one test result from registration through the node detail page. Allow for the existing 60-second API cache and network snapshot cadence. Check the persisted scan ID, URL, time, category and first/last ledger. Do not infer exact affected files from a range.

## Contract

The worker advances its traversal header independently of the safe resume cursor. The first unresolved interval limits the returned cursor. Without a first ledger the cursor stays at its previous value. A later transport abort retains earlier findings and records a connection error. Each failing range gets one call and up to three retries after 30, 60 and 120 seconds.

The v1 response adds optional `incomplete` for transport failures. Older responses deserialize with false. `hasError` includes incomplete attempts and scanner faults. The public verification list excludes connection errors. Use `hasArchiveError` for archive defect warnings and `scannerErrors` for unsupported entries. The detail view renders each independently even if the network snapshot has not caught up. The latest verified cursor is not a repair location.

## Regression test

Use Node 24, pnpm, a disposable local PostgreSQL database and Chrome or Playwright Chromium. From the repository root in PowerShell, set `DATABASE_TEST_URL` to the test database URL and optionally set `RADAR_E2E_CHROME` to a local Chrome executable. Run:

```powershell
pnpm build:ts
pnpm test:history-delivery
```

The test creates a random schema with the scan entities and removes that schema on exit. The user needs schema creation privileges. Run it separately from tests that reset the database. It serves a loopback-only API and builds the actual Vue node header and REST repository in memory. Cases cover clean history, a checkpoint finding followed by success, a finding followed by transport failure, transport failure alone, and a TypeScript scanner fault. It exercises both scanner adapters at the range boundary using synthetic responses, bypasses real sleeps and supplies a synthetic job lookup. The HTTP client uses a local fetch adapter. The browser fixture stubs the surrounding store, unrelated warnings and router with a clear network flag. No live Stellar archive, production database or deployed website is contacted.
