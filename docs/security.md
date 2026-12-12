# Security

## Configuration model

Steward does not use environment variables for product behavior.

- runtime settings are persisted in SQLite
- system settings are persisted in SQLite
- auth settings are persisted in SQLite
- provider metadata is persisted in SQLite
- secrets are stored in the encrypted vault

## Secrets and vault

Steward stores device credentials, OAuth tokens, and provider secrets in the vault.

- encrypted at rest with AES-256-GCM
- new Linux vault keys wrapped with AES-256-GCM using an independent mounted key, with legacy machine-bound reads retained
- Windows DPAPI and macOS Keychain protection on native installations
- protected against offline volume theft when the mounted key is kept separately. The running application can decrypt credentials
- not rendered back to operators after storage

## Identity and access

Steward supports:

- one-time local setup code and local users
- session auth
- API token auth
- OIDC
- LDAP

Protected API routes require an identity even on first run and on legacy open or hybrid installations. The bootstrap transaction verifies local proof and closes enrollment after the first account. The public health endpoint reports process liveness only. See [operator recovery guidance](operator-guide.md#existing-vaults-and-recovery).

An explicit denial in the first matching policy rule remains binding during a maintenance window, including previously saved production rules whose descriptions mention an exception. Review those policies before scheduling changes.

## Auditability

Steward records:

- append-only audit events
- durable job state
- playbook evidence and gate results
- settings history with effective timestamps

All mutations should be attributable and reviewable.

## Execution safety

Mutation work is guarded by:

- policy evaluation
- action classes
- approval TTLs and escalation
- safety gates
- verification steps
- rollback steps
- repeated-failure quarantine

## Network posture

Steward is designed to run inside the managed network.

- no cloud dependency is required for core operation
- remote access relay behavior is optional
- credentials are scoped to the devices Steward should manage

## Release checklist

Before public release:

- run `npm run lint`
- run `npm run test`
- run `npm run build`
- verify vault initialization and auth bootstrap flows
- verify durable job workers and playbook approval handoff
- verify pack signing and verification flows if distributing managed packs

## Operational boundaries in the Stewardess test build

The service API token has Owner authority. Protect it like an administrator password. Prefer individual cookie sessions for attribution. Browser clients using the service token retain it in local storage. Never paste tokens into URLs, chat messages, screenshots or diagnostics. Protect both web and viewer connections with TLS outside the isolated test environment.

New manual playbook approvals bind device identity, address and operation details to the reviewed request. Review the operation again if a target changes. Older pending requests may need to be recreated. A failed or interrupted external action can have partial effects. Check the device and the audit record before retrying.

The test instance starts with discovery disabled. Treat this setting as a scheduling control. Network isolation is still necessary for untrusted workloads, devices and provider endpoints. See [implementation status](stewardess/IMPLEMENTATION_STATUS.md) for remaining release risks.
