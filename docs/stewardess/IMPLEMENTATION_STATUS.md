# Stewardess implementation status

December 11, 2026 · Isolated test milestone

The six initial audit documents describe the upstream baseline. This page tracks the subsequent implementation. The [roadmap](DEVELOPMENT_ROADMAP.md) retains the broader acceptance criteria. Production release gates remain open.

## Original problem reports

| Issue | Implemented | Remaining evidence or limitations |
| --- | --- | --- |
| A · Docker heap | Build-only `BUILD_HEAP_MB` defaults to 4096. The two pinned Fontsource packages supply Roboto and IBM Plex Mono locally so compilation no longer needs Google Fonts. Docker installs its own Linux dependencies. | The heap limit excludes native and other process memory. No minimum host size or peak memory guarantee. |
| B/C · Provider configuration | Optional keys on compatible local providers, separate draft model lookup, endpoint-specific secret references with legacy fallback, disconnect guard, serialized saves and attempted key rollback on state failure. | Single-process coordination. A crash between vault and SQLite writes still needs reconciliation. Real gateway acceptance pending. |
| D · Unsupported parameters | SQLite-backed API style and temperature controls for compatible providers. Custom auto mode omits temperature even for unknown aliases. | No complete reasoning-model capability registry. Validate each gateway's streaming and tools. |
| E · HTTP chat | Secure random fallback for browsers missing randomUUID, insecure-context warning, draft retention on failed submission. Chat history waits for authentication and offers retry on failure. The chat context resets when the signed-in identity changes. | Verify in real browsers through an HTTPS proxy and test interrupted streams. HTTP still lacks transport confidentiality. |
| F · Docker discovery | Runtime discovery defaults off. Manual requests are gated and new scanner scheduling is suppressed when disabled. | Bridge reachability remains unresolved. No per-network authorization, preview, cancellation guarantee or routed-network validation. No live discovery performed. |
| G · Vault recreation | New Linux vaults rely on a persistent independent wrapping key. Missing data and wrong keys fail closed. Added [offline recovery and rotation](../operator-guide.md#offline-backup-and-restore) and removed automatic database replacement on corruption. | Preserve original identities for legacy vaults. No automatic legacy migration or scheduled backup service. |
| H · Diagnostics | Public passive health and protected readiness with a request ID, SQLite, vault, queue and last activity indicators. | A successful check does not prove worker freshness or provider availability. Full correlation and configurable log controls remain open. |

## Security and reliability

- First Owner enrollment needs local proof. Anonymous protected routes are closed. Token URLs were removed from state streaming. Credential and remote terminal routes require elevated roles. Use device settings for secrets. The chat credential tool only exposes metadata.
- Approval changes include a pending-state transaction, authenticated attribution, scope checks for device and operation, and a policy recheck. Reissue older manual requests that lack scope evidence. External side effects still need crash reconciliation and a full review across all execution paths.
- SSH command paths now require trusted host keys. Stored browser credentials require a trusted target. Review evidence exports, model inputs, alternate transports and device trust provisioning before adding real credentials.
- Dependency work updated Next.js, Vitest, the lockfile and Node types for Node 22. The original ESLint Next preset and React Hooks plugin remain after a trial upgrade reported 69 additional errors. Rules were not disabled. Revisit the preset upgrade separately.

## Validation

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
sh tests/docker/browser-smoke.sh stewardess-ci-steward
```

The GitHub workflow includes this check. No hosted run was initiated.

## Remaining roadmap

Prioritize P0 recovery and authorization gaps above, then P1 worker startup, graceful shutdown and crash reconciliation. P2 still needs signed release artifacts, proxy and viewer verification, rollback exercises, public branding and broader diagnostics. P3 adapter certification and sustained monitoring benchmarks and P4 extension isolation, IPv6 and multi-site tenancy remain future work. No release was published.
