# Security

## Configuration model

Steward does not use environment variables for product behavior.

- runtime settings are persisted in SQLite
- system settings are persisted in SQLite
- auth settings are persisted in SQLite
- provider metadata is persisted in SQLite
- secrets are stored in the encrypted vault

## Sign-in and evidence

SQLite limits validly shaped login requests to eight per normalized username across local and LDAP methods in a 60-second window. Owner enrollment has a separate eight-attempt window. Both share a 60-request ceiling per 60 seconds. Successful attempts count too. A shared limit can temporarily block legitimate users. No forwarded client address is trusted. Role changes and disabling an account invalidate existing sessions. Supply fresh secrets when moving a configured directory or identity provider to a different destination.

New chat screenshots are stored as ordinary SQLite content, outside the encrypted credential vault. By default new images expire after 30 days. A zero-day setting disables new captures. Existing images retain their prior deadlines, including any with no deadline. Expiration does not erase backups. Each image is limited to 8 MiB and is deleted logically with its chat session. Protect the volume, WAL, snapshots and backups. Each rotation assigns a new service identity. The previous identity's SQLite images remain linked to their chats but cannot be retrieved by the new token. Older files lack ownership metadata and are restricted to Owner authority. Earlier embedded images and existing transcripts are unchanged. Text preview masking covers common secrets but cannot detect everything, especially sensitive pixels. Use synthetic data during testing. Screenshot storage and retrieval recheck the attributed session principal. For legacy sessions, image ownership remains enforced separately. Review shared observations and embedded content separately from screenshot expiry. The [offline review](operator-guide.md#restored-site-access) reports only counts. Production data handling and outbound filtering still need deployment-specific review.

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

Apply the [release risk policy](stewardess/RELEASE_RISK.md) before publishing. Complete these checks for a public release.

- run `npm run lint`
- run `npm run test`
- run `npm run build`
- verify vault initialization and auth bootstrap flows
- verify durable job workers and playbook approval handoff
- verify pack signing and verification flows if distributing managed packs

## Operational boundaries in the Stewardess test build

The single service token defaults to ReadOnly when issued. Existing tokens retain Owner authority during migration. Review their use before rotating. Prefer individual cookie sessions for attribution. All clients holding the same token share one role and identity. The role limits API actions, but read access still includes operational state. Per-device scopes are unavailable. Set an explicit expiry when issuing a token. Tokens issued without an expiry require manual revocation.

Browser token sign-in uses session storage. The first tab to read a legacy local-storage token moves it to session storage. Sign out to clear the tab's copy. Browser sign-out does not revoke the server credential. A service authorization header takes precedence over the cookie and an invalid token cannot fall back to a session. Remove stale authorization headers before using a cookie session. Never paste tokens into URLs, chat messages, screenshots or diagnostics. Protect both web and viewer connections with TLS outside the isolated test environment.

New manual playbook approvals bind device identity, address and operation details to the reviewed request. Review the operation again if a target changes. Older pending requests may need to be recreated. A failed or interrupted external action can have partial effects. Check the device and the audit record before retrying.

The test instance starts with discovery disabled. Treat this setting as a scheduling control. Network isolation is still necessary for untrusted workloads, devices and provider endpoints. See [implementation status](stewardess/IMPLEMENTATION_STATUS.md) for remaining release risks.

## Chat session access

New conversations and onboarding transcripts belong to the signed-in user or issuing service identity. Replacing a service token removes direct access to its old conversations. Even Owners cannot open another identity’s attributed chats via the chat API. Legacy and system-created conversations without an identity are accessible to Owners. Device summaries, operator notes, gateway communications and audit evidence may be shared separately.

## Site delegation limits

Use dedicated site grants for limited inventory access. Existing user and service roles are installation-wide. Never give a global account to a site-only delegate. Verify device placement before issuing grants, especially for legacy devices assigned to the default site. Treat device names as visible to delegates. Restoring an older database can restore a grant revoked after the snapshot. Review and revoke restored grants before reopening access. Shared workers, credentials and evidence still require isolation before hosting mutually untrusted tenants.

### Playbook authorization on upgrade

Reissue pending or waiting manual approvals from older releases. Version 3 binds the decision to the request, approver, deadline, site, device, environment, tier, policy inputs and ordered operations. Changes to these fields invalidate manual approval. The digest detects changes against the stored decision and does not protect against an administrator rewriting the database.

The worker checks current operator authority, policy and deadline at dispatch and resume. Token replacement, account disablement, role loss and disabled authentication methods can invalidate queued work. The last fifth of the review window allows one reminder without extending the deadline. Missing or malformed deadlines expire. Reviewing an interrupted run must include checking device state before requesting a replacement.

### OIDC sign-in

Configure the exact HTTPS issuer string from your provider, including any trailing slash. Discovery and code exchange reject redirects. The issuer must advertise HTTPS endpoints and return signed ID tokens with an expiration, issue time, subject and nonce. Multiple audiences require an authorized party matching the client ID.

Complete sign-in within ten minutes in the same browser and on the same application origin. Starting another sign-in replaces the browser proof. Restart sign-in after an upgrade or changes to provider settings. Callback failures use fixed error codes to keep provider responses out of browser history.

### LDAP sign-in

Before upgrading, verify local Owner access and configure a trusted LDAPS endpoint. Plain LDAP and StartTLS URLs are unsupported. Supply a server URL without embedded credentials, a separate base DN, and a filter containing `{{username}}`. Sign-in requires one matching entry. The connection test requests a base search, including when no bind DN is supplied. Allow the service identity to read that base.

### Audit evidence

New audit events and their replay copies mask recognized credential fields and omit raw command bodies, headers and output. The same filtering applies when reading historical audit events without altering stored history. Playbook receipts retain operation identifiers and bounded, masked output. Filters cannot identify arbitrary secrets in free text. Keep credentials out of commands and operator notes and restrict access to raw databases, historical exports and backups.

### SSH host identity

The P0 review build uses an in-process password client. It checks the enrolled public host key before authentication and does not use workstation agents, command-line passwords, WinRM secrets or automatic trust on first contact. Each credential is bound to the device, site, account, IPv4 address, port and fingerprint. The host key check is unauthenticated and its result alone cannot establish identity. [Verify it independently](operator-guide.md#ssh-enrollment-and-vm-replacement). A replacement requires a fresh key comparison and records both fingerprints in the action history. Approval keeps the existing password available for subsequent authorized use.

### Legacy transports

The P0 review build binds saved MQTT, WinRM and Telnet credentials to the local inventory endpoint. [Legacy exceptions](operator-guide.md#legacy-device-connections) require administrator acknowledgement and expire after 30 days. These exceptions permit interception or impersonation. Use isolated networks and unique passwords. Disable legacy access and end active sessions when no longer needed. Automatic MQTT reconnect requires a validated credential and rechecks its current scope. WinRM receives the password over a process pipe.

Managed browser login uses only validated HTTP Basic credentials for the enrolled HTTPS origin and account. Credentials restricted to a particular adapter are excluded. Review the site, address and port before migrating saved credentials. A browser session already granted by the device may outlast credential changes. Revoke it separately.

### Chat credentials

Use the device credential form. The review build rejects recognized inline credentials and filters tool previews, provider replay and chat summaries. Partial tool arguments are withheld. Free text and images can still contain sensitive material. Review before sending, and rotate any secret disclosed in an earlier conversation.

### Remote desktop viewer grants

Manual viewer access requires a current Admin or Owner identity. The server derives the lease holder from that identity and checks the signed session, lease, holder, mode and expiry again before returning connection details. Released grants cannot create a replacement lease. Request fresh access after an upgrade. Use the embedded viewer for service-token sessions because a separate tab has no shared token storage. Internal browser sessions carry an independent temporary proof. Exclude viewer URLs and WebSocket query strings from proxy logs.

Desktop credentials are bound to the device, site, protocol, enrolled IPv4 address and port. Update each existing RDP or VNC credential by re-entering its secret before use. A custom port requires the same numeric `scopeJson.desktopPort` at enrollment and port in the session request. The defaults are 3389 for RDP and 5900 for VNC. Invalid and pending credentials are excluded. RDP requests network level authentication and certificate verification even for older saved sessions. Use a certificate trusted by the gateway with the correct address. These controls do not provide encryption for a plaintext VNC transport. Keep VNC confined to an isolated, protected network.

### Public research requests

Public research uses HTTPS on port 443 and requires a DNS hostname. Each new connection checks all resolved addresses and uses a checked address for the TLS connection. A mixed public and private answer is rejected. Research does not follow redirects, run page scripts or open a browser fallback. Responses above 1 MiB are discarded. Sites that depend on redirects or client rendering may yield no excerpt. Keep an outbound firewall policy in place for deployment-specific internal routes.
