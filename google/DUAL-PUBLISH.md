# Historical dual-publishing rehearsal

The December 2026 migration briefly copied approved publications to Google while the previous host remained active. That process is retired. Its deployment, form, public preview hosts and dual-publication workflow are no longer available. Treat any previously issued preview hostname as untrusted.

For current operations use [Google services](README.md), [Portal approval](../PORTAL-PUBLISHING.md) and [release recovery](../AUTOMATIC-RELEASE.md#recovery). The old branch and fixture release IDs below cannot restore the live editorial database.

## Historical results, December 27, 2026

These isolated test results document a historical rehearsal with simulated storage, Firestore and notification observations. The checks did not exercise live delivery, credentials, IAM or DNS.

| Observation | Served source | Fixture release prefix | Simulated receipts |
|---|---|---|---|
| First publish, event visible in three locales | c6585dc4 | d9babf07abef | 1 |
| Event and calendar expire, Pages still stale | c6585dc4 | d9babf07abef | 1 |
| Object upload 20 returns 503 | c6585dc4 | d9babf07abef | 1 |
| Pages changes immediately before activation | c6585dc4 | d9babf07abef | 1 |
| Copy alone retried successfully | 7a6354de | 966feacd0c2e | 2 |
| Duplicate job, unchanged | 7a6354de | 966feacd0c2e | 2 |
| Pointer rollback with approvals held | c6585dc4 | d9babf07abef | 2 |
| Restore verified second release | 7a6354de | 966feacd0c2e | 2 |

Node 22.24.0 passed 186 tests. Local replay took 12.47 seconds including 3.24 seconds for the first publish and 3.09 seconds for the successful retry. It made 17 simulated Pages checks and zero mail calls. The dated cover changed from `5d03aec5` to `b032fdf0` while the old immutable cover and expired event poster retained their bytes. Both markers agreed after each switch. The retry read and verified 301 already staged objects across attempts. A render crossing a content or calendar boundary can produce a new release ID. Investigate any incomplete older prefix separately and never force retention past an inconsistent inventory. Timings and pins are local evidence only.
