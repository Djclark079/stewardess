# Stewardess implementation status

## Reliability and Discord candidate

The application at `dbc09f2` is a local Linux AMD64 candidate. The [signed preview](../../compose.review.yml) remains at `52372a3`. The following additions require a newer build.

| Area | Changes | Boundary |
| --- | --- | --- |
| Provider setup and chat | A save stages an encrypted key and commits its reference with the settings. An unchanged pending turn can reuse its delivery ID after reload in the same account and tab for up to 24 hours. | Browser storage can be unavailable. Test the intended provider profile before use. |
| Interrupted work | Service recovery can finish after a lost verification when execution receipts and an authorized readback agree. SQLite tests check that reconciliation persists without repeating the mutation. | Missing proof or ambiguous device state requires operator review. |
| Diagnostics | Request IDs link queued work to attempts, worker logs and audit events. | External services can have independent request IDs. |
| Discovery and devices | Administrators can preview interface coverage without sending traffic and revoke a saved legacy transport approval on a device. Discovery rechecks authority during work. | A preview cannot prove reachability. In-flight operations may take time to stop. |
| [Discord](../operator-guide.md#discord-bot-delivery) | Configure briefings and reminders separately from incident and approval alerts. Tokens stay in the vault. Delivery tests use simulated responses. | Outbound only. No real messages sent. Decisions stay in Stewardess. |

Type checking, lint and 399 tests across 77 files passed. Release workflow fixtures and the repository protection checks passed. Local SQLite replays used 200 simulated devices with restarts, failed delivery and clock changes. The routing and persistence round includes all 200 devices. These accelerated results measure application behavior on the development host, excluding physical network and provider latency.

| Simulated duration | Observations | Expected alerts verified | Round p95 | Slowest round |
| --- | ---: | ---: | ---: | ---: |
| Two days | 576,000 | 400 | 41.6 ms | 287.6 ms |
| Seven days | 2,016,000 | 1,400 | 47.8 ms | 1,622.5 ms |

The isolated Ubuntu 26.04 build used 418 approved inputs. Native module, clean state, capture, isolated profile and locked vault checks passed. Chromium exercised simulated provider failures, Discord setup, secret masking, disable and removal over HTTP and proxied HTTPS. HTTPS also covered viewer reconnect, SSH host replacement and legacy approval revocation. The replacement worker took over 3.236 seconds after lease expiry in this run.

Upgrade, rollback to restored state and token migration across restart passed from both `c4468fc` and `52372a3`. Scheduled encrypted backup and offline recovery passed with disposable data and keys. Persistent backups remain disabled in the test project.

**Release recommendation** — Proceed to preview review. The local [package gate](RELEASE_RISK.md) passed for preview without exceptions. Stable approval remains outstanding. The production npm audit reported no advisories, but 104 bundled components lack independently verified versions. Review upstream build references separately from confirmed runtime versions. Repeat the checks on the exact publication artifact, verify its signature and attestations, and complete the sensitive evidence and representative recovery reviews before stable release.

## P0 review build

The [signed preview](../../compose.review.yml) includes these changes. The [release run for `52372a3`](https://github.com/Djclark079/stewardess/actions/runs/50580752800) verified the Linux AMD64 image, signature, SPDX inventory and build record. The subsequent CI changes do not change the deployed image.

| Area | Changes and regression evidence |
| --- | --- |
| P0.1 Enrollment | Owner session tests cover expiry, invalidation, cookie flags and rejection of an invalid service token even with a valid cookie. |
| P0.2 Vault | Recovery tests reject a partially populated rotation destination and check that a failed rotation preserves the source. |
| P0.3 Authorization | A concurrent denial prevents approval from taking effect. SSH requests require an enrolled credential and skip ambient workstation authentication. |
| P0.4 Evidence | Chat rejects recognized inline credentials before provider dispatch. Tests cover cancelled tool streams, replay, summaries and saved audit output. Browser passwords require an enrolled HTTPS origin and account. |
| P0.5 Device trust | [SSH enrollment](../operator-guide.md#ssh-enrollment-and-vm-replacement) checks the host key before authentication. Tests cover a replacement VM, stale approval, missing exit status and bounded output. [Legacy transport approvals](../operator-guide.md#legacy-device-connections) are scoped and time limited. MQTT rechecks saved credentials on reconnect. |
| P0.6 Recovery | The full offline review checks integrity and foreign keys. Ten snapshots during writes exercised restoration of a 200-device fixture, both databases, vault contents and supporting files. |

Node 26 on the local AMD64 VM passed lint, type checking and 384 tests across 77 files. The release context check approved 415 committed build inputs. The image passed native architecture and clean-state checks, isolated profile execution, simulated capture and HTTP and HTTPS browser tests. Browser checks covered SSH key replacement without authentication and legacy approval and revocation without contacting a physical device.

Production use still requires an exact-image package and bundle review, sensitive evidence review and recovery using representative data under operator control. Physical device certification remains pending. All credentials, keys and backups used for these rehearsals were disposable. No persistent backup destination was enabled.

## Node 26 LTS candidate

The Ubuntu 26.04 AMD64 build at `c98b4a0` used Node 26.15.1 and better-sqlite3 12.11.1. The development build and the build from 410 approved release inputs had matching runtime fingerprints.

The local AMD64 run passed lint, type checking, 354 tests across 75 files, isolated profile execution, synthetic packet capture, HTTP and HTTPS browser checks, worker failover, unattended encrypted backup and restore, token migration and rollback to the signed preview using disposable state. Both native installer scripts passed syntax checks. Native installation was outside the container test.

The 200-device replay passed two simulated days on disk and seven on memory-backed storage. The weekly run processed 2,016,000 observations and 1,400 expected outage alerts across 10,080 rounds. These simulations cover routing, persistence and mocked delivery. Physical device testing and sustained production uptime remain open.

## Signed Ubuntu 26.04 AMD64 preview with Node 26 LTS

The previous deployment used the [signed preview from `c4468fc`](https://github.com/Djclark079/stewardess/actions/runs/50564625180). The deployed image runs Node 26.15.1 and TShark 4.6.11 on Ubuntu 26.04.1 LTS. Independent verification covered the signature, SPDX inventory and build record. After the isolated upgrade, the app and relay matched the signed image, the health endpoint returned HTTP 200 and both SQLite databases passed integrity checks. Stable approval remains open.

## Ubuntu 26.04 AMD64 candidate · December 19, 2026

The review branch now builds Ubuntu 26.04 with Node 22 and a [verified upstream TShark build](TSHARK.md). Capture remains off by default. The application runs without added capabilities. The candidate omits Pebble and the unused X server. Chromium runs headless.

The isolated AMD64 build passed 354 tests and type checking. The 40-site test timed out during parallel work and passed on a serial rerun with the original timeout. HTTP and HTTPS browser checks, worker failover, isolated profile execution, simulated capture, unattended encrypted backup and recovery, token migration and rollback to restored Debian state passed with disposable fixtures.

Independent image and SPDX scans agreed on 272 advisory IDs. The development check found no high, critical or known-exploited matches. The 104 unversioned framework bundles remain fingerprinted, with 64 possible upstream matches requiring separate assessment. Keep release decisions private. This rehearsal does not authorize stable publication or change the signed deployment.

## Earlier Debian security review · December 19, 2026

The [AMD64 development build](https://github.com/Djclark079/stewardess/actions/runs/50534767048) was rebuilt and its SPDX inventory scanned independently. It has 782 package matches across 344 advisory IDs. There were 12 fewer IDs and no new IDs relative to the pinned review baseline. No direct ID matched the CISA catalog used for this snapshot. A scan is a point-in-time check.

| Disposition proposed for the original 58 decisions | IDs |
| --- | ---: |
| No longer detected | 4 |
| Affected utility or service absent | 7 |
| Mitigated by deployment controls | 6 |
| Managed residual risk | 10 |
| Isolated preview only | 31 |

A private register rehearsal permits isolated preview and blocks stable. The proposed decisions have not been approved for release. Recheck the candidate tree, packages, runtime, deployment privileges and advisory data before requesting approval. Do not copy decisions to a different source tree or deployment. That rehearsal used the earlier Debian baseline.

All 104 components without declared versions have installed file fingerprints. The upstream build mapping provides 101 possible version references, with three components attributable only to the enclosing framework. The separate upstream comparison returned 64 possible advisory matches. These are unconfirmed leads and are excluded from the installed totals.

The local suite passed 354 tests in 75 files. Encrypted recovery exercised both databases, 200 synthetic devices, 2,000 observations, private evidence and an interrupted job. A read-only report identifies evidence needing review. The [optional capture overlay](../operator-guide.md#packet-capture-opt-in) separates packet processing from vault and state volumes. The worker refusal path was exercised without network access. Real packet collection, physical device testing and production recovery remain outside this review.

## Risk-based release assessment · December 19, 2026

The [release policy](RELEASE_RISK.md) separates package matches from release decisions. A fresh check of the signed inventory at `25b79ed` found 799 matches across 356 advisory IDs. The highest severity per ID was critical for 4, high for 53, unknown for 1, medium for 153, low for 22 and negligible for 123. No ID matched the CISA catalog downloaded for that assessment. A missing version on 104 npm inventory records limits coverage. These are point-in-time totals for the earlier Debian image. The lockfile update is separate.

Stable approval remains open. Review exposure in both deployment modes, resolve inventory gaps, validate recovery with representative data and complete the sensitive evidence review. No exceptions were granted by this assessment.

## Initial release scope · December 18, 2026

The [pinned review deployment](../../compose.review.yml) targets Linux AMD64. The [signed chat reliability release](https://github.com/Djclark079/stewardess/actions/runs/50457760420) at `25b79ed` passed signature, inventory and build verification. See [original issues A–H](#original-problem-reports) for the current results.

The local suite passed 351 tests across 74 files, TypeScript and lint. Tool repair accepts only lossless JSON unwrapping and declines ambiguous inputs. Automatic continuation carries forward the SDK transcript, including paired tool calls and results. Streaming and standard SDK tests use a simulated provider. Widget summaries require a confirmed write before reporting creation or update. Failed tool results retain specific, bounded explanations with credential masking. The two-day Linux replay measured 72.9 ms at the 95th percentile per routing and persistence round.

| Priority | Review evidence | Limits for this release |
| --- | --- | --- |
| P0 | Bootstrap, authorization, backup and recovery tests use disposable data. The [package summary](../operator-guide.md#package-review) reports fix states separately from match counts. | Production package review, evidence handling review and representative recovery remain open. No persistent backup destination is configured for the test project. |
| P1 | [Abrupt container exit](https://github.com/Djclark079/stewardess/actions/runs/50454346796) led to replacement leadership 1.386 seconds after lease expiry in one run. Browser tests cover retries with the same delivery ID. | The lease itself lasts at least 90 seconds. Interrupted external changes can still require manual review. |
| P2 | [Linux checks](https://github.com/Djclark079/stewardess/actions/runs/50454549874) cover proxy streaming, simulated viewer reconnect, worker startup, encrypted recovery, upgrade and rollback. | The project is isolated. These results do not certify a production reverse proxy or live remote desktop. |
| P3 | The weekly replay and mixed outage tests below measure routing, persistence and notification behavior. | Physical device certification is deferred. No claims about live network coverage or real incident accuracy. |
| P4 | Only a global Owner can annotate IPv6 and overlay addresses. Tests check that changes write completed audit records without scheduling work. Delegated roles can read inventory and summaries only. | Active IPv6 and overlay management, delegated administration and independent tenant hosting are deferred. Custom JavaScript is limited to isolated scoring. |

## December 18, 2026 · Initial release boundaries and recovery checks

Delegated access stays read-only for this release. Both site roles were denied grant management, address administration and revocation replay even when the request included an Owner cookie. The [offline recovery review](../operator-guide.md#restored-site-access) now counts recovered access and unfinished work across both databases. The broader check runs separately from the image.

Local tests passed across 71 files (326 tests). The mixed-fleet fixture routed 3,000 synthetic observations over one simulated hour. Ten devices each had two outages while 40 stayed healthy. The receiver returned HTTP 503 for the first 20 minutes, with three database restarts across the run. The worker processed up to three jobs per round. All 20 expected alerts reached the simulated receiver once, with no alerts for unaffected devices. This measures routing from supplied findings. Delayed alerts can arrive after recovery. Real receivers still need to deduplicate retries.

## December 18, 2026 · Verified Ubuntu upgrade

The [signed Linux AMD64 release](https://github.com/Djclark079/stewardess/actions/runs/50450763059) at `7bf5f11` supersedes `2170998`. CI verified the signature, build record and SPDX inventory. Offline compilation took 67 seconds. The two-day Linux simulation measured 58.5 ms at the 95th percentile per routing and persistence round.

The isolated Ubuntu project ran the verified digest for both the application and relay. All three services were healthy, both SQLite integrity checks passed, liveness returned 200 and anonymous state, vault, readiness and backup requests returned 401. The internal network, loopback bindings and unenrolled state remained intact. Capture, discovery and scheduled backups stayed off. The temporary rollback copy was removed after verification.

The [restored grant check](../operator-guide.md#restored-site-access) ships in the source checkout separately from the image. Local checks including this recovery test passed 324 tests, TypeScript and lint. The production and site isolation reviews remain open.

## December 18, 2026 · Delivery recovery and weekly simulation

Local TypeScript, lint and all 323 tests passed. The additional seven-day simulation ran 200 devices through 10,080 rounds, with 2,016,000 observations and 1,400 expected alerts. Routing and persistence took 34.6 ms at the 95th percentile and 2,897.5 ms at maximum on the local development machine. The fixture advances a simulated clock, reverses time and reopens both databases. It checks integrity, foreign keys and delivery completion. These timings exclude real network and provider latency.

Run the longer fixture with `npx --no-install vitest run tests/lib/fleet-replay.test.ts --config vitest.weekly.mts --reporter=verbose --silent=false`. The release workflow keeps the two-day fixture.

- P0 and P3 bind pending alerts to their destination and credential reference. Drain old deliveries before upgrading. Channel edits recheck permissions and concurrent changes. A crash during rotation can leave an unused credential in the vault. Webhook receivers should deduplicate by Idempotency-Key.
- P1 rechecks playbook ownership at checkpoints. An unchanged chat retry in the same session reuses the unconfirmed delivery ID until acknowledgement, session removal, sign-out or page reload.
- P2 readiness distinguishes historical backup verification from verification under the current policy. Scheduled backups remain disabled in the test deployment. Workflow checkout no longer retains credentials.
- P4 bounds the isolated scoring queue and provides Owner inspection and replay of pending site revocation records. Delegated access remains read-only.

## December 18, 2026 · Debian 13 AMD64 rollout

The [signed review image](https://github.com/Djclark079/stewardess/actions/runs/50445442429) at `2170998` pins the Linux AMD64 Debian 13 base and verifies the Microsoft feed installer checksum. The image includes packet capture with the usual opt-in requirement. It omits PowerShell's PSResourceGet module. The read-only smoke test gives the service user temporary home storage and checks command availability without connecting to a remote machine.

The release passed native module, browser, worker restart, recovery, upgrade and rollback tests. The simulated two-day run with 200 devices measured 63.5 ms per routing and persistence round at the 95th percentile. The release compile took 70 seconds.

The isolated Ubuntu project upgraded from `2f10bb5` to `2170998` after [validation of the pinned digest](https://github.com/Djclark079/stewardess/actions/runs/50446986018). The app and relay matched the signed Linux AMD64 image. All three services reported healthy. The state and audit databases passed SQLite integrity checks. Liveness returned 200. Anonymous requests for state, vault, readiness and backup settings returned 401.

The project stayed unenrolled on an internal network with loopback-only published ports. Discovery, packet capture and scheduled backups remained disabled. The temporary in-memory rollback copy was removed after verification. Physical device certification and production review remain open.

## December 18, 2026 · Isolated AMD64 review

The [signed release](https://github.com/Djclark079/stewardess/actions/runs/50440376370) at `2f10bb5` supersedes `6bae979`. Local tests passed across 68 files (310 tests), with TypeScript and lint clean. CI verified the release digest, build attestation and SPDX inventory. Offline compilation took 68 seconds. The 200-device, two-day simulation measured 88.3 ms at the 95th percentile over 2,880 routing and persistence rounds with 400 alerts. This measures simulated monitoring, not production incident latency.

- P0 restricts public research to bounded direct HTTPS responses from checked addresses. Webhooks now require supported settings. Review [notification migrations](../api.md#notification-channel-settings) before upgrading.
- P1 tests interrupted provider streams and replay over HTTP and proxied HTTPS. Stored error summaries omit provider bodies.
- P2 [rollback checks](https://github.com/Djclark079/stewardess/actions/runs/50440639502) verified the previous signed baseline, both SQLite integrity checks and the restored site's link to the original audit ledger.
- P3 rejects late discovery results on loss of authorization, shutdown or timeout and signals packet collection to stop. Other transports may run to their own deadlines.
- P4 adds explicit device, network and family selection to Owner inventory reads. Ambiguous matches require an annotation ID. No new remote access is granted.

The production gates and simulation limits below remain in effect. Keep persistent backups disabled for the isolated review.

## December 16, 2026 · Isolated review

The [signed AMD64 review release](https://github.com/Djclark079/stewardess/actions/runs/50001186674) at `6bae979` supersedes `2fe8af6`. It keeps tshark installed in a single image. Packet capture requires a fresh opt-in even on upgrade because the earlier default could be saved without explicit consent. Tests cover fresh settings, historical reads and re-enabling and disabling capture. Local checks passed 295 tests across 66 files, TypeScript and lint. The release compiled offline in 46 seconds. The 200-device replay measured 290.8 ms at the 95th percentile per round on this Linux runner. The earlier run measured 89.1 ms. The cause of the variation is unconfirmed.

Earlier dated entries below describe prior revisions.

| Priority | Verified in this iteration | Remaining limits |
| --- | --- | --- |
| P0 | Independent passphrase fixture, strict envelope boundaries in recovery and normal use, three encrypted restores during continuous writes. Webhooks require direct HTTPS and omit receiver bodies from failure records. Device screenshots use bounded offline rendering. | Package disposition, full destination and evidence review, and recovery drills on representative operator data remain production gates. Persistent backups stay disabled. |
| P1 | After a lost acknowledgement the worker first quarantines the run. For a scoped and still authorized service recovery, only the worker winning that transition can request a fresh verification read. Simulated systemd, Docker and Windows checks passed. | A running service cannot prove which action changed it. Any further mutation requires fresh authorization. Other interrupted workflows stay quarantined. More provider disconnect and process termination scenarios remain. |
| P2 | Pinned Node base and Playwright version, runtime npm removal and a comparison of OS package versions, Node, Chromium, package manifests and native modules between builds. | Package repositories still change. Component comparison does not establish identical image bytes. Validate each operator's proxy before exposing the service. |
| P3 | Discovery checks permissions and attached interfaces between phases and enrichment batches. Two simulated days included restarts, clock reversal and a failed provider delivery followed by retry. | Active transports may continue until timeout. Interface fixtures cannot certify physical devices or live host, rootless and routed deployments. |
| P4 | Delegation remains read-only. Conflicting credentials fail closed. The inventory and summary endpoints recheck grant and membership after audit. A 40-site fixture reused one address, interrupted audit writes, reopened both databases and reconciled 39 revocations in two batches. | The fixture simulates the local audit outage only. Independent isolation review, site keys, separate worker boundaries and remote partition recovery remain open. IPv6 and overlay records are inventory only. Custom JavaScript is limited to the optional isolated scoring runner. |

[Earlier release validation](https://github.com/Djclark079/stewardess/actions/runs/49997843558) verified the signed Linux AMD64 digest for the previous baseline, its SPDX inventory and build record. The independent builds matched on the checked runtime components. The release build compiled offline in 43 seconds. Linux fleet routing and persistence measured 89.1 ms at the 95th percentile. [Follow-up validation](https://github.com/Djclark079/stewardess/actions/runs/49998212830) also tested hash-only token migration, rotation and restart on a disposable volume.

An isolated Ubuntu AMD64 rollout used the verified digest for the application and relay. All three services were healthy. Both SQLite integrity checks passed. Liveness returned 200 and anonymous requests for state, vault, readiness and backup settings returned 401. The project remained unenrolled with loopback bindings and no persistent backup mount. The temporary rollback snapshot was removed after verification.

The local fleet replay recorded 400 notifications across 576,000 observations. The 95th percentile was 44.3 ms per round of 200 devices for routing and persistence, excluding network polling and real provider latency. The 40-site local fixture took 44 ms for 40 allowed and 40 denied requests in one run. Neither timing is a production service guarantee.

## December 13, 2026 · Isolated review

The review branch through 93d5724 passed 281 local tests across 64 files, TypeScript and lint. The additional socket fixture exercised request limits and recovery after a timeout. The release input check verified 403 committed files. Treat older snapshots below as history. These results support isolated evaluation only.

| Priority | Implemented and tested | Remaining acceptance work |
| --- | --- | --- |
| P0 | Expiring service tokens, browser-bound OIDC, verified LDAPS, staged identity credentials, filtered audit and HTTP evidence, origin-bound HTTP and desktop credentials. Scheduled encrypted backup pins overlapping database snapshots. A test restores the pair while a fixture writes every two milliseconds. | Independent legacy migration fixtures, complete destination and evidence review, advisory disposition and extended recovery load tests. |
| P1 | Worker drain and handover, durable operation receipts, current authority checks, phase-aware rollback and quarantine. Atomic chat delivery claims and synthetic interruption tests. Session updates retain active leases and history. | Additional provider and crash scenarios, including independent readback after an uncertain mutation. |
| P2 | Linux AMD64 only. Signed digest workflow, HTTPS proxy setting, simulated viewer, approval tracing, worker log levels, passive readiness and upgrade rollback rehearsal. | Review package findings, reproducibility across rebuilds and deployment-specific proxy validation. |
| P3 | Network grant and exclusion preview, guarded aging, preflight and verification fixtures for systemd, Windows and Docker. A replay covers 200 devices over 1,440 simulated minutes. | Transport cancellation, representative network modes, extended soak and physical-device certification. All compatibility claims here are limited to simulations. |
| P4 | Signed profile v1 runs only in a separate networkless container. Site-bound dual-stack inventory, local execution boundaries, audited read-only delegation and revocation during a delayed response. | Custom operational extensions, overlay transport, independent isolation review, site-specific keys, worker isolation and partition recovery. |

[Earlier release validation](https://github.com/Djclark079/stewardess/actions/runs/49087394924) verified the Linux AMD64 digest, SPDX package inventory and signed build record. Application compilation took 48 seconds with networking disabled. The simulation produced 400 notifications across 288,000 observations, with 62.8 ms p95 for routing and persistence per round. This excludes device polling and real provider latency. HTTPS viewer reconnection, interrupted message delivery, encrypted recovery and baseline rollback checks passed. Grype reported matches at medium severity or higher. Treat package triage as a production blocker.

Backups remain disabled by default. Recovery exercises use disposable keys and storage. Keep the operator recovery key and the vault wrapping key independent before enabling a real schedule. See the [operator guide](../operator-guide.md), [credential migration guidance](../security.md) and [profile contract](../packs-sdk.md#custom-javascript-profiles-v1).

## December 12, 2026 · Authorization, recovery and monitoring

The earlier baseline had 189 passing tests across 52 files on Node 22.24, with TypeScript and lint clean. These checks use synthetic inputs.

| Work | Implemented and exercised | Remaining limits |
| --- | --- | --- |
| P0.3 and P1.5 | Explicit authenticated decisions, fresh authority checks, expiring approvals, version 3 approval scope, and stale job owner rejection. Device environment and tier survive background updates. | Reissue prior approvals after upgrade. Verify uncertain external results before retrying. |
| P0.4 | Settings control deadlines for new screenshot captures. | Old screenshots, exports and backups need separate retention review. |
| P0.2 and P0.6 | Scoped state transactions preserve playbooks and approvals. Restore rejects broken foreign keys. Known-passphrase vault recovery verifies fresh encryption offline. | Historical single-file databases and JSON state require separate migration. |
| P1.2 | Provider saves recheck authority after validation and vault writes. Disabling the final provider survives restart. Disconnect removes its endpoint and OAuth secrets in one vault replacement. | A failed replacement leaves credentials intact. Retry Disconnect after correcting storage. This does not revoke upstream access. |
| P3.3 | Finding updates retain evidence links. Each reopening gets a new notification identifier. A durable job can repair a missing delivery and skip a recorded success. | A crash after external delivery and before recording success may still send a duplicate. |
| P4.3 | Site revocation queues an audit event in the same transaction. Tests cover audit outage, replay after a lost acknowledgment, session-only mode and denial of global operations. | Only inventory is delegated. See the [proposed boundaries](../architecture.md#shared-control-plane-and-site-delegation) for the isolation review. |

### Reproduce the monitoring replay

Run `npm test -- tests/lib/fleet-replay.test.ts --reporter=verbose --silent=false`. The fixture routes 50 synthetic devices through 24 simulated one-minute rounds, two outages per device, a database reopen and a backward clock change. Both SQLite files are on disk. The webhook is mocked. All 1,200 observations retained finding references, 50 incidents resolved, and 100 outage notifications reached the mock. An additional retry case tests duplicate submission and lost delivery state.

One local Mac run measured 45.8 ms at the 95th percentile for routing and persisting a batch of 50 observations. The sample excludes device polling and notification delivery. It gives no production latency guarantee. A sustained real-time run, hardware adapters and a representative false-positive study remain open.

For a simulated day run `npx --no-install vitest run tests/lib/fleet-replay.test.ts --config vitest.fleet.mts --reporter=verbose --silent=false`. On the same Mac, 200 devices across 1,440 rounds produced 288,000 observations and the expected 400 simulated alerts. The first attempt exposed a full history sort on every write. After indexing observation time and trimming in the write transaction, the replay finished in 47.8 seconds with a batch p95 of 42.4 ms and a maximum of 225.8 ms. The global 5,000-record limit retained the latest 25 rounds with intact links for all 200 devices. At this rate, longer investigations require separate evidence retention.

### Isolated Ubuntu validation

The test project upgraded from `2995d42e` through `648b2ea3` and `18083616` to `955d70d7` (source archive tags). The latter includes changes through `f191e54`, including notification recovery and queue delay reporting. The subsequent retention optimization, revocation retry and provider selection fixes were exercised locally. For these builds the staging Dockerfile reused Linux AMD64 dependency layers after confirming the lockfile and manifest matched apart from the project name. It restored the current manifests before compiling. Run normal CI from the repository Dockerfile for release validation.

All three candidates passed worker startup, Chromium, token migration, isolated rollback, vault recovery and native module checks. All three pre-upgrade snapshot checksums passed. After replacement, all three services were healthy. Access and liveness returned HTTP 200. Anonymous state, vault and readiness returned 401. The relay remained loopback-only. The persistent instance had zero users, no enabled API token and required first enrollment.

Public AMD64 review releases now use an explicit commit marker and a separate publication job. See the [registry procedure](../operator-guide.md#public-amd64-review-images). The earlier private-only job stays gated to a private repository.


## December 12, 2026 · Chat access

After the token milestone in `cfa18ac`, P0.4 now separates new transcripts by user or service identity. Onboarding uses the same scope. Legacy sessions stay unattributed and require Owner access. Shared device records and operator notes remain shared. The local regression suite exercises real SQLite, including denied reads, mutations, stream cancellation and rotation.

## December 12, 2026 · Service token roles and revocation

The recovery and worker milestone below is committed locally as `31bdf11`. Subsequent work advances P0.1, P0.3 and P0.4.

- Owners can assign one of the five existing roles to a replacement token. New tokens default to ReadOnly. A one-time migration retains Owner for existing credentials. [Review and rotate legacy tokens](../operator-guide.md#service-token-rotation).
- Service credentials take precedence over cookies. Token rotation assigns a new service identity for approval decisions and chat images. Browser sign-in uses tab storage. Revoked credentials lose state-stream access on the next authorization check.
- Local lint, TypeScript and 149 tests across 43 files passed. The tests include a permission matrix, migration, stale service requests, revoked streams and attribution of a denied action.
- The first Ubuntu browser run caught a chat history request by a ReadOnly client. The server rejected it. The UI now checks the operate permission before starting chat and hides its navigation for restricted roles.
- Service access remains a single shared credential. Separate integration identities, automatic expiration, per-device scopes, transcript isolation and a full route-by-route review remain open. Existing tokens with Owner authority require operator review.

The corrected `stewardess-test:2995d42e` passed both Chromium runs, including the Auditor role selector, Owner cookie separation, token login and sign-out. The previous `f9d3cf42` image supplied a legacy token for the upgrade test. Rotation to ReadOnly persisted across restart. Worker startup, offline recovery and rollback checks also passed. The image reported Linux AMD64 and all three native Node modules were x86-64. The pre-upgrade snapshot checksum passed. During container replacement the relay briefly reset connections. Once all three services reported healthy, liveness and access returned 200 and anonymous state, vault and readiness returned 401. The isolated project still had zero accounts and no token enabled.

Run the additional migration test on AMD64 Linux with the unscoped legacy image and the scoped candidate already available locally. It creates a disposable Owner, upgrades, rotates the token and restarts without external networking.

```sh
sh tests/docker/token-migration.sh legacy-image:tag candidate-image:tag
```

## December 12, 2026 · Recovery, access and worker lifecycle

The prior milestone is recorded in local commit `a9e7834`. The following changes build on it.

| Roadmap area | Added | Still open |
| --- | --- | --- |
| P0.1 | Shared SQLite login and bootstrap limits, cross-site request checks, Owner controls for auth settings, session revocation on role changes and identity-provider secret replacement checks | Scoped service identities, broader federated sign-in and session testing |
| P0.2 and P0.6 | [Legacy Linux conversion](../operator-guide.md#migrating-a-legacy-linux-vault), trial restore before backup publication, source-change checks, WAL and link validation | Passphrase-era recovery, automatic scheduling, failure injection across every write boundary |
| P0.4 | Chat images scoped to their creating identity, legacy file restrictions and common credential masking for tool previews | Transcript isolation, retention, outbound destination policy and end-to-end evidence testing |
| P1.1 and P2.3 | Opt-in restart under an active Owner and unlocked vault, leader-aware readiness and shutdown handlers | Multi-process handover, complete in-flight draining and tracing |
| P1.5 | Conditional job claims, persisted playbook intent and quarantine of uncertain dispatches on retry | Automatic device readback, full policy and interactive execution review |
| P2.2 | Disposable upgrade and snapshot rollback test | Configured installations with real workloads, proxies and viewer connections |

Local verification passed 137 tests across 42 files, TypeScript and lint. The worker test disables container health requests to exercise startup before any UI traffic. The rollback test uses a separate restored volume and an unenrolled database. Run both on AMD64 Linux with local image tags.

```sh
sh tests/docker/worker-smoke.sh stewardess:local
sh tests/docker/rollback-smoke.sh previous-image:tag candidate-image:tag
```

### Ubuntu validation

The isolated Compose project upgraded from `39a14ee2` to `stewardess-test:f9d3cf42` on the Steward agent. The tag comes from the source archive hash. The image reported Linux AMD64 and all three native Node bindings checked were x86-64 ELF. Browser enrollment, synthetic provider setup and HTTP chat streaming passed. Worker tests confirmed opt-in persistence, locked-vault refusal and startup without HTTP traffic. The disposable rollback rehearsal passed.

The first recovery run could not read the bind-mounted script. After correcting its permissions, the first WAL check rejected a reused SQLite log containing 13 active frames in 1,004 slots. The corrected standalone tool (SHA-256 prefix `319ae34e`, tested separately from the app image) accepted identifiable prior generations. Forced and clean stops both passed the five-start fixture with missing and wrong keys, unchanged ciphertext, encrypted backup and restore. Use the current repository tool for recovery.

The stopped pre-upgrade volume snapshot passed its checksum. All three services reported healthy, the app network remained internal and only loopback ports were published. The access page and liveness returned 200. Anonymous state, readiness and vault requests returned 401. The project still has zero users and starts on demand. No live discovery or real device credentials were used.

## December 11, 2026 · Earlier isolated test milestone

The six initial audit documents describe the upstream baseline. This page tracks the subsequent implementation. The [roadmap](DEVELOPMENT_ROADMAP.md) retains the broader acceptance criteria. Production release gates remain open.

## Original problem reports

| Issue | Implemented | Remaining evidence or limitations |
| --- | --- | --- |
| A · Docker heap | Build-only `BUILD_HEAP_MB` defaults to 4096. The two pinned Fontsource packages supply Roboto and IBM Plex Mono locally so compilation no longer needs Google Fonts. Docker installs its own Linux dependencies. | The heap limit excludes native and other process memory. No minimum host size or peak memory guarantee. |
| B/C · Provider configuration | Compatible providers support optional keys, draft model lookup, endpoint-specific secret references and serialized saves. | Manual API keys use immutable vault versions committed with the provider profile. A crash can leave an unreferenced encrypted version until disconnect. Live gateway acceptance remains open. |
| D · Unsupported parameters | [Provider profiles](../operator-guide.md#openai-compatible-provider-profiles) specify API style, temperature, reasoning effort, token field and supported features. | Test the selected profile against the intended gateway. |
| E · HTTP chat | Chromium checks cover HTTP and proxied HTTPS, draft retention, interrupted streams and retry identity. | HTTP lacks transport confidentiality. An unchanged retry can reuse its ID for a day in the same tab and account. Blocked session storage limits recovery to memory. |
| F · Docker discovery | Discovery defaults off. SQLite stores scope and interface rules. The runtime API previews attached private IPv4 coverage. | A preview cannot establish bridge reachability. Physical and routed validation remain open. |
| G · Vault recreation | Persistent wrapping keys, locked startup, encrypted scheduled backup and operator recovery have disposable test coverage. | Preserve matching keys and state. Review the [recovery procedure](../operator-guide.md#offline-backup-and-restore) before migration. Persistent backups remain disabled in the isolated project. |
| H · Diagnostics | Protected readiness reports a request ID, database and vault status, worker leadership, queue conditions, activity, provider summary and backup verification. Worker log level is configurable. | Readiness does not contact providers or validate external device reachability. End-to-end correlation across every job is incomplete. |

## Historical validation notes

The sections below describe earlier revisions. Use the release scope and issue table above for current results.

### Security and reliability

- First Owner enrollment needs local proof. Anonymous protected routes are closed. Token URLs were removed from state streaming. Credential and remote terminal routes require elevated roles. Use device settings for secrets. The chat credential tool only exposes metadata.
- Approval changes include a pending-state transaction, authenticated attribution, scope checks for device and operation, and a policy recheck. Reissue older manual requests that lack scope evidence. External side effects still need crash reconciliation and a full review across all execution paths.
- SSH command paths now require trusted host keys. Stored browser credentials require a trusted target. Review evidence exports, model inputs, alternate transports and device trust provisioning before adding real credentials.
- Dependency work updated Next.js, Vitest, the lockfile and Node types for Node 22. The original ESLint Next preset and React Hooks plugin remain after a trial upgrade reported 69 additional errors. Rules were not disabled. Revisit the preset upgrade separately.

### Validation

- Node 22.24 in an isolated Mac checkout with local native SQLite binding. TypeScript, ESLint and 120 tests across 40 files passed. The npm audit snapshot reported zero known vulnerabilities including development dependencies. No OS image scan or independent security review was performed.
- Synthetic fixtures exercise enrollment, policy, provider requests, browser ID fallback, disabled discovery, readiness and redaction. Offline tests cover database and evidence restoration, key rotation, wrong keys, existing destinations and damaged ciphertext.
- Ubuntu uses native Linux AMD64 builds from a source-only archive. The test deployment uses an internal app network and separate loopback relay. Its ports and volume names differ from the repository's general Compose example. No real provider, device or user credentials are required by the fixtures.

### Ubuntu test results

Image `stewardess-test:39a14ee2` (Linux AMD64, Docker ID prefix `0f9d91ded57a`) passed the repository browser smoke script on Ubuntu, including an actual insecure HTTP origin, an authenticated synthetic provider and a streamed reply with temperature omitted. The pre-login chat 401 was absent. Separate temporary containers confirmed enrollment, sign-in, draft isolation, endpoint-change rejection, provider persistence, discovery off, readiness and vault recovery across five starts with correct, wrong and absent wrapping keys. Vault ciphertext stayed unchanged after the provider save.

The app, relay and guacd reported healthy after the upgrade. The internal network and loopback-only host ports 13010 and 13011 were verified. Health and access returned 200. Anonymous state, vault and readiness returned 401. The persistent instance still required first-owner enrollment. Pre-upgrade tar copies were checksummed and stored privately on the server. These unencrypted copies contain sensitive first-run state and must remain access restricted.

The first browser run exposed an unhandled 401 while requesting chat sessions on the anonymous enrollment screen. The fix delays loading until sign-in. The initial test driver also raced the application's redirect and a shell history expansion corrupted a later test snippet. Both test setup errors were corrected.

A fresh disposable installation returned 404 for the absent digest and 502 for initial unconfigured provider lookups. The draft lookup succeeded once the synthetic endpoint and key were supplied. These initial requests still generate noise. Network failures on real endpoints require separate investigation.

The recovery rehearsal used disposable Linux state, including a saved provider secret, and the repository offline tool. Node 22 emits an experimental warning for its built-in SQLite module. Retain independent backups and rehearse restoration before relying on this workflow.

### Repeating the browser check

Run on an AMD64 Linux Docker host with OpenSSL. The script uses an ephemeral test key, private temporary state, the image's bundled Chromium and a loopback-only fake provider. External networking is disabled. The HTTP origin is a test-only browser mapping, so the Web Crypto fallback is exercised without exposing credentials to a network.

```sh
docker compose -p stewardess-ci build steward
sh tests/docker/browser-smoke.sh stewardess:local
```

The GitHub workflow includes this check. No hosted run was initiated.

## Earlier roadmap snapshot

Prioritize the remaining P0 authorization, recovery and evidence gaps, then P1 handover, crash reconciliation, provider capability profiles and interrupted chat delivery. P2 still needs signed release artifacts, proxy and viewer verification, rollback exercises, public branding and broader diagnostics. P3 adapter certification and sustained monitoring benchmarks and P4 extension isolation, IPv6 and multi-site tenancy remain future work. No release was published.

## December 12, 2026 · Shared control plane

P4.3 begins with [delegated site inventory](../api.md#delegated-site-inventory). Two SQLite sites with overlapping device addresses exercise role projections, global endpoint denial, token expiry, site deletion and revocation. No delegated writes, site-level vaults, partition recovery or cross-site worker isolation are claimed. Global identities retain installation-wide access.

P2.4 updates the UI, package identity, local image and MIT attribution. The P2.1 private review job requires a private repository, a verified existing private package and a marked push and verifies a Linux AMD64 digest. Local workflow syntax checks do not establish that the hosted job or registry verification succeeded.

## December 12, 2026 · Monitoring replay and release checks

At 5b6a616 the extended SQLite replay processed 200 synthetic devices for 1,440 simulated minutes. Two outages per device yielded 400 notifications through a mock transport, including a database reopen and a backward clock step. Routing and persistence per round took 32.6 ms at p95 and 124.9 ms maximum on the local Apple Silicon development machine with Node 22.24. This excludes notification delivery and device collection. The test ran for 43 seconds and does not measure sustained production uptime or discovery freshness.

Public release validation now runs the extended replay. The exact release image must also pass HTTPS chat and disposable backup recovery before registry login. The hosted validation job for 9704bd7 passed the HTTPS proxy and recovery checks on Linux AMD64.
