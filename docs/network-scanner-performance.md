# Q4 D2 network scanner performance

## Endpoint diagnostics benchmark

PostgreSQL 15.13 on the Radar development machine, using isolated schemas. Both
versions started with 152,000 historical endpoint candidates and replayed the
same 1,400 failed connection attempts. The attempted addresses shared 48,000
historical candidate rows. The other 104,000 candidates used unrelated
addresses. Preparation included seed selection and loading the cooldown set.

| Code         | Endpoint preparation | Endpoint diagnostics | Candidate rows written | Observations inserted |
| ------------ | -------------------: | -------------------: | ---------------------: | --------------------: |
| `0ef5774`    |              3.926 s |             24.110 s |                 48,000 |                48,000 |
| Q4 candidate |              0.215 s |              0.222 s |                  1,400 |                 1,400 |

The diagnostic write stage was **109× faster** in this replay and wrote 34×
fewer rows. The baseline wrote an observation and updated candidate state for
every historical identity at a failed address. The candidate records one
observation for each usable attempt and updates the applicable endpoint evidence
in one transaction. An unreachable address carries no evidence about the
historical public keys that used it. Explicit probes still report identity
mismatches, and authenticated attempts retain the observed key.

## Live local verification

The local Radar scanner connects to Stellar pubnet and persists results to
development PostgreSQL. The D2 brief records scans taking roughly five minutes
before the regression and over 20 minutes afterward. The table uses measured
local runs on the current main branch and this patch.

Both versions used the local Python FBAS service
(`withobsrvr/python-fbas:0.2.0`). The baseline used 25 crawl connections with an
empty cooldown set. The Q4 runs used 50 connections, info-level logging, and
recorded gossip failures. Their local FBAS container was capped at two CPUs and
3 GB of memory. Runtime differences therefore include parallelism, cooldown, and
changes in the live peer network. The PostgreSQL replay isolates the diagnostic
write change.

| Code and run              | End to end | Overlay crawl | Attempts | Authenticated attempts | Connected peers | Validating peers | Quorum sets in crawl | Gossip addresses skipped |
| ------------------------- | ---------: | ------------: | -------: | ---------------------: | --------------: | ---------------: | -------------------: | -----------------------: |
| `0ef5774` local baseline  |   5m 02.7s |     249.582 s |    1,591 |                    231 |             228 |              105 |                    — |                        0 |
| Q4 candidate, local run 1 |   2m 12.2s |      80.093 s |      544 |                    230 |             227 |              105 |                  105 |                    1,099 |
| Q4 candidate, local run 2 |   2m 18.2s |      83.281 s |      517 |                    229 |             226 |              105 |                  105 |                    1,078 |
| Q4 candidate, local run 3 |   2m 54.2s |     125.815 s |    1,440 |                    231 |             228 |              105 |                  105 |                      175 |

Baseline duration is measured between the job's start and success check-ins. The
new completion record measures scan data loading through persistence and
excludes job check-in and the startup network configuration update.
Authenticated attempts are counted from wire attempt outcomes. Connected peers
are distinct public keys, so a peer can contribute more than one successful
attempt. The baseline did not log a crawl quorum-set count.

A warm cooldown covers up to 15 minutes. Configured peers, known node addresses,
explicit endpoint declarations, and previously authenticated addresses remain
eligible. The crawler still verifies overlays, receives SCP messages and quorum
sets, and runs the configured FBAS analysis before publishing results.

The third scan started with 632 addresses still on cooldown, down from 1,630 at
the start of run 2. It processed 1,440 attempts and still finished in under
three minutes.

All three scans persisted the same 105 validating public keys and quorum-set
hashes as the baseline. Python FBAS succeeded on each scan and confirmed quorum
intersection with a 30-node transitive quorum set and a top tier of 30 nodes
across 10 organizations. The three confirmed ledger heights advanced from
66,050,081 to 66,050,134.

| Stage (seconds)      | Local run 1 | Local run 2 | Local run 3 |
| -------------------- | ----------: | ----------: | ----------: |
| Endpoint preparation |       2.542 |       0.117 |       0.175 |
| Overlay crawl        |      80.093 |      83.281 |     125.815 |
| Endpoint diagnostics |       0.103 |       0.080 |       0.192 |
| Node enrichment      |      24.990 |      21.195 |      24.001 |
| Organization scan    |       0.017 |       0.011 |       0.010 |
| Fbas analysis        |      23.779 |      33.096 |      23.650 |
| Persistence          |       0.583 |       0.386 |       0.356 |

Local completion log excerpts

```jsonl
{"scanId":"2026-12-17T21:07:36.757Z","release":"q4-local-candidate","durationMs":132198,"status":"ok","dryRun":false,"activeValidators":105,"latestLedger":"66050081"}
{"scanId":"2026-12-17T21:09:49.936Z","release":"q4-local-candidate","durationMs":138214,"status":"ok","dryRun":false,"activeValidators":105,"latestLedger":"66050106"}
{"scanId":"2026-12-17T21:12:09.196Z","release":"q4-local-candidate","durationMs":174249,"status":"ok","dryRun":false,"activeValidators":105,"latestLedger":"66050134"}
```

The TypeScript build and all 1,177 unit tests passed. Radar's local frontend and
nodes API both returned HTTP 200 after the scans.

## Release verification

Join `Network scan stage` records to `Network scan finished` by `scanId`. The
completion record has the network ID, deployed release SHA, elapsed
milliseconds, completion status, dry-run flag, active validator count, and
latest confirmed ledger. The stage records give endpoint preparation, overlay
crawl, endpoint diagnostics, node enrichment, organization scan, FBAS analysis,
and persistence timings. The overlay record gives completed connection attempts,
authenticated attempts, distinct connected peers, validating peers, quorum sets,
and gossip addresses actually skipped.

To extract the relevant JSON lines from a scanner log export:

```sh
jq -Rc 'fromjson? | select(.msg == "Network scan stage" or .msg == "Network scan finished")' scanner.log
```

Use successful persisted scans (`status == "ok"` and `dryRun == false`) and
check the logs in chronological order so an intervening failure cannot be
mistaken for a consecutive success. Report the crawl counts and validator counts
alongside duration. Capture results from the same network across releases and
retain the stage records for scans outside the operating window. Staging and
production evidence is pending. The runs here exercise the normal scanner entry
point with live peers and local infrastructure.
