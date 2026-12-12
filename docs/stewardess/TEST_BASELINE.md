# Stewardess test baseline

See [implementation status and validation](IMPLEMENTATION_STATUS.md) for work after the initial audit.

Audit date December 10, 2026. Revision `ea6a4762737dc9ce57f21ff1d3e536bdfe102125`, branch `main`. Validation used a temporary export of the revision on Darwin ARM64. The passing test and build runs used Node 22.24.0 and npm 10.9.9, matching the production/CI Node major. The audit did not run the application, access existing state or credentials, or scan networks. Public dependency, advisory and build-font services were used.

## Dependency installation

- The first `npm ci --ignore-scripts --no-audit --no-fund` under Node 26.15.0 failed with npm registry DNS resolution blocked in the sandbox. An offline cache attempt returned `ENOTCACHED`. The successful registry-enabled retry installed 703 packages under Node 26 and warned that this major falls outside the locked SQLite binding's engine range.
- A checksum-verified official Node 22 download supplied the supported runtime. `npm rebuild better-sqlite3` passed under Node 22.
- Plain `npm ci` was skipped because its [postinstall](../../package.json#L6) can invoke operating-system package managers, download Chromium, and start or provision Docker/guacd. Validation instead followed the existing [CI installation pattern](../../.github/workflows/ci.yml).

## Lint and tests

| Check | Outcome |
| --- | --- |
| `npm run lint` | Passed on Node 22. |
| `npm run test` | Passed on Node 22. 34 test files and 91 tests. No baseline failures or test edits. |

[Vitest](../../vitest.config.mts) runs in Node with TypeScript aliases. Most route and orchestration coverage uses fixtures or mocks. Real SQLite is exercised by schema and [backup-copy restore](../../tests/lib/autonomy-migration-restore.test.ts) tests. Existing tests cover provider/OAuth logic, chat errors and tool-call repair, onboarding, credential metadata, policy and playbook routing, job views, autonomy and mission replay, Telegram, discovery subnet helpers and widget routing. No line-coverage report was generated, and the count measures tests rather than feature coverage.

## Production build

The initial `npm run build` reached webpack and failed resolving `fonts.googleapis.com` for IBM Plex Mono and Roboto. The network-enabled retry passed compilation, TypeScript validation, static generation and trace collection without a heap override. It took approximately 29 seconds and reported peak process RSS of 2,595,684,352 bytes (2.42 GiB). This is one warm-retry macOS measurement and is not a required Linux VM memory budget or total container peak. The locked font-build dependency is confirmed. The reported Linux heap failure remains unverified.

## Docker and deployment

Docker CLI 29.10.1 was present. `docker compose build steward` could not run because the Compose plugin was absent, and `docker version --format '{{.Server.Version}}'` reported no local daemon socket. Image build, image inventory, Linux runtime startup, AMD64/ARM64 parity, Compose and guacd behavior, Linux container vault recreation, HTTPS reverse proxy, Tailscale Serve and Arcane were not validated. No CI run result was inferred from the workflow definition.

## Dependency audit

Both registry-enabled checks returned exit 1 because advisories were reported. Counts are npm's package-level vulnerability summaries, including transitive classifications, and can change with advisory data.

| Command | Total | Low | Moderate | High | Critical |
| --- | ---: | ---: | ---: | ---: | ---: |
| `npm audit --omit=dev --json` | 22 | 11 | 2 | 7 | 2 |
| `npm audit --json` | 42 | 13 | 11 | 13 | 5 |

Next and next-auth were the two production package entries rated critical. WebSocket and validation dependencies also need triage. The audit did not establish reachability of individual CVEs or assess Debian, PowerShell, Chromium, guacd or the resulting image filesystem.

## Reproduction on an isolated runner

Check out the audit SHA into a disposable directory. Use Node 22, an empty state directory, a Linux Docker engine with Compose v2 for the last command, and public registry and font access. Run dependency audits independently if they return nonzero. The image build downloads public tool dependencies. Fixture tests and direct browser/integration tests should keep runtime egress isolated from actual devices and providers.

```sh
npm ci --ignore-scripts
npm rebuild better-sqlite3
npm run lint
npm run test
npm run build
npm audit --omit=dev --json
npm audit --json
docker compose build steward
```

For the Linux memory comparison, run the image build on a clean builder for each target architecture under recorded VM and cgroup limits. Record exit status and footprint before testing the reported 4 GiB old-space build override in a disposable image-build experiment. Keep total VM memory distinct from V8 heap. Record whether Chromium and PowerShell packages resolved for each architecture.

## Highest-value missing coverage

| Layer | Proposed tests |
| --- | --- |
| Unit and property | Vault state machine with malformed and prior-format fixtures, seeded concurrency/interruptions, network scope normalization, capability profiles, policy deny precedence, endpoint and artifact boundaries. |
| API and mocked integration | Fresh and migrated auth modes, role/method coverage, approvals and proof binding, duplicate queue claims, restart reconciliation, test-only credentials and transport fakes, provider drafts/capabilities and secret redaction. |
| Browser | Owner onboarding, safe credential entry, settings probe/save, HTTP chat draft preservation, TLS cookie flags, SSE/cancellation, and authenticated viewer over a proxy. |
| Container and protocol | Disposable Linux amd64/arm64 setups, SQLite and vault backup/restore/recreation, idle runtime startup, optional desktop/capture profiles, synthetic VLAN scope and packet-capture capability boundaries. Use fake SSH/WinRM/HTTP/SNMP/MQTT and browser targets on an isolated network. |
| Release | Verify artifact signatures, image SBOM/advisories, compatibility with prior data, restore fallback, and observable readiness through a real shutdown and restart. |

Measure coverage by security and recovery invariants first. Add line or branch coverage once a stable report exists and use it to spot uncovered decisions.
