# Operator Guide

## Quickstart

### Local development

```bash
npm install
npm run dev
```

Open `http://localhost:3010`.

### Docker on Ubuntu x86_64

The source build produces `stewardess:local`. Keep the existing Compose project name, service `steward`, volume `steward_state`, and key path during upgrades. Changing the project name can select a fresh volume. The internal session cookie, database paths and adapter identifiers retain their original names for compatibility.

Compose selects Linux AMD64 for Stewardess and guacd. Docker installs native dependencies in the target image. The build context excludes local dependencies, state and Next output. Keep the app at one replica per state volume.

For a **fresh install**, provision a random 32-byte wrapping key once on the Ubuntu host. The following example creates a root-only host directory and a file readable by UID 1001 in a standard rootful Docker deployment. It refuses to overwrite an existing key. Back up the key separately in protected storage before saving credentials.

```bash
sudo install -d -m 0700 /etc/steward
sudo sh -ec 'umask 077; set -C; openssl rand -hex 32 > /etc/steward/vault-key'
sudo chown 1001:1001 /etc/steward/vault-key
sudo chmod 0400 /etc/steward/vault-key
docker compose up --build -d
```

Compose mounts this file read-only at `/run/secrets/steward_vault_key`. Native Linux installations need the same file at the latter path readable by their service user. For Arcane, ensure the file exists on the Docker host, the service can read it, and the project retains its existing `steward_state` volume mounted at `/app/.steward`. Check UID mappings separately for rootless or remapped Docker.

Ports 3010 and 3011 bind to host loopback. For remote use, publish the web UI through an authenticated HTTPS reverse proxy or Tailscale Serve. Verify the viewer WebSocket separately. Open `/access` first, then read the one-time setup code privately from the container console.

```bash
docker compose exec steward cat /app/.steward/setup-code
```

For native development read `.steward/setup-code` in the project directory. Enter it with the first Owner username and password. Existing local accounts require sign-in, including installations previously using open access. Existing token or federated configurations keep their authentication methods.

### Existing vaults and recovery

Before changing an existing deployment, stop writes and make a verified copy of the entire state volume, including both databases and WAL files, vault files and artifacts. Retain the original container and identity until legacy recovery is verified. An older Linux vault can still depend on its original username, hostname and home directory. A new mounted key alone cannot unlock it. Automatic legacy rewrapping is pending. Offline rotation applies only to mounted-key vaults. Avoid recreating the only working legacy container.

For a mounted-key vault, restore the matching protected key and complete volume together while the service is stopped. Confirm file ownership, restart one instance, and check Settings → Vault and the expected credential count before allowing work. If locked, preserve all files and check the original key, volume, permissions and backup integrity. A passphrase-era marker or a partial vault needs separate recovery. Never delete vault files to clear an error.

## First 30 minutes

1. Open `/access` and create the first operator account.
2. Confirm vault access.
3. Configure a model provider in Settings.
4. Leave discovery off unless every reachable network is authorized and isolated. The manual scanner and new scheduled cycles require opt-in in runtime settings. Existing work can continue.
5. Review discovered devices and provide credentials only for systems Stewardess should manage.
6. Set runtime policy, autonomy defaults, and maintenance windows.
7. Review the inbox, findings, and approvals.

## SSH enrollment and VM replacement

These controls are in the P0 review build. The signed preview from `c4468fc` predates them.

1. Open the device console through the hypervisor or another trusted management channel. On an OpenSSH server with an Ed25519 host key, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256`. Copy just the `SHA256:…` fingerprint. Use the server host key, never a user's key.
2. Open **Devices → Manage → Access → Credentials** for the device. Choose **Add Credential** or edit the existing unpinned entry. Select SSH or PowerShell over SSH, confirm the IPv4 address and port, then enter the verified fingerprint, username and password. The default port is 22. The client prefers Ed25519, then ECDSA and RSA with SHA-2.
3. Save and use an authorized validation operation. Saving alone does not validate access. An old unpinned entry cannot authenticate. Changing the address, username or port requires the password again.

When a replacement VM reuses the same address and port, edit its existing credential and select **Check server key**. Check the new fingerprint against the new VM's console. If they agree and you expected the change, tick the verification box and select **Approve replacement key**. This action updates only that credential's pin and keeps its password. The new host can receive that password at the next authorized sign-in. Edit other fields separately. A previously validated credential needs validation again.

If a change was unexpected, cancel and investigate the device identity. Do not approve based solely on the key shown by the network check. If the VM also changed address or account, enroll it separately with a verified key and retire the old entry. Stewardess keeps its own pins in SQLite. Editing `known_hosts` on a workstation has no effect.

## Legacy device connections

In the P0 review build, **Manage → Access → Credentials** lets an administrator select the transport for each MQTT, WinRM or Telnet credential. Edit existing unbound credentials and re-enter the password to bind them to the inventory address and port. Use verified TLS where available. Telnet starts disabled.

A connection without TLS can expose traffic or passwords. Skipping certificate verification lets an impostor impersonate the server. On an isolated network with a dedicated low-privilege account, choose only the mode the device requires, check the port, acknowledge the warning and save. Approval lasts 30 days. The credential list shows the deadline. To revoke early, edit that credential, select **Disable access** and save. Stop open sessions before changing access. Review the risk again before renewing.

An exception does not override device policy or authorize another port. A verified TLS failure does not cause an automatic retry with weaker settings. An older client may still lack support for the selected protocol. The WinRM client no longer changes Windows TrustedHosts. SSH always requires an independently verified key.

## Daily operations

- Check the inbox for critical incidents, approvals, and recommendations.
- Review device findings and timelines before approving mutation work.
- Use chat for questions like "what changed", "why was this slow", or "show open approvals".
- Review daily digests and mission briefings for backlog and risk.

## Approvals and autonomy

Stewardess supports:

- observe-only devices
- safe auto-remediation
- policy-gated medium and high risk actions

Approved actions become durable playbook runs and execute through the control plane queue. Every run records status, evidence, and audit history.

## Runtime validation

Run before merge or release:

```bash
npm run lint
npm run test
npm run build
```

## Host requirements

Some features depend on local tooling:

- `nmap`
- `tshark`
- SNMP utilities
- Playwright browser runtime
- PowerShell (the Ubuntu 26.04 candidate omits the PSResourceGet package manager and retains the remoting commands)
- `guacd` for remote desktop

The Linux AMD64 candidate ships a separately built TShark with capture disabled by default. Apply [capture tool updates](stewardess/TSHARK.md) by rebuilding and replacing the image. Keep the control plane unprivileged. The optional worker is the only service that needs capture capabilities.

Before replacing a running deployment, verify the signed digest, stop all writers and preserve the old image reference and a protected snapshot of state. Rehearse recovery offline. To roll back, restore that snapshot into a separate volume and start the previous digest against it. Review restored access and pending jobs before reconnecting.

## Data location

Local state is stored under `.steward/`:

- `steward_state.db`
- `steward_audit.db`
- `vault.enc.json`
- `vault.key`

## Troubleshooting

- If live updates stall, check `/api/state/stream` and the control-plane queue in the UI.
- If a playbook is approved but not running, inspect durable jobs and the playbook run status.
- If discovery looks stale, trigger `POST /api/agent/run` and verify scanner leases are healthy.
- If a provider fails, Stewardess keeps core monitoring state local; restore the provider and retry the blocked action.

## Offline backup and restore

Use the repository tool with Node 26 LTS from the matching source checkout on a trusted host for initialized Linux mounted-key installations. Stop all writers first. The tool cannot detect other processes writing to the source. Mount the complete state directory read-only. Both databases, the matching vault files, and regular files including WAL and evidence must be present. Symlinks are rejected. Keep the wrapping key and an independent random backup key outside both trees. Restrict access to the parent directory and keys.

Example with the stopped volume mounted at `/mnt/state`, the original key at `/etc/steward/vault-key` and a private working directory outside the volume. Run with sufficient access to read both. Generate the backup key once and escrow it separately.

```sh
umask 077
(set -C && openssl rand -hex 32 > backup.key) || exit 1
node tools/offline-state.mjs backup /mnt/state snapshot backup.key /etc/steward/vault-key
node tools/offline-state.mjs restore snapshot/archive rehearsal backup.key /etc/steward/vault-key
```

Use fresh output paths each time. Restore authenticates the encrypted manifest and files, checks both SQLite databases and decrypts the vault before publishing `rehearsal/state`. Treat restored files as sensitive. To rotate the wrapping key, append a new independent 64-hex-character key file path to the restore command. Only the restored copy uses the new key. Keep previous key material for historical backups.

Test a copy in a fresh isolated volume with service ownership (normally UID 1001), the matching key and the corresponding image version. Compare expected records, evidence and vault status before switching. For rollback, restore the previous snapshot with its image and key in a separate volume. Never run an older image against a migrated volume without checking schema compatibility. On database errors, preserve files and investigate before retrying.

### Restored site access

A snapshot can contain a site token revoked after backup. Before reconnecting, keep the restored instance isolated from users, networks and devices. After migrating the working copy, stop the service. From a matching source checkout with the Node version specified by that checkout, run the read-only check on that copy.

```sh
node scripts/check-restored-grants.mjs rehearsal/state
```

Exit 2 means unrevoked grants or pending revocation records remain. This includes expired tokens in case the clock changes. Start only the isolated copy, use the Owner [grant API](api.md#delegated-site-inventory) to revoke every remaining grant, then drain the audit backlog via `POST /api/sites/revocations`. Stop the service and repeat the check. Reissue only the approved grants after recovery.

Exit 1 means the check could not verify the copy. Exit 0 covers only those two counts. Review global accounts, sessions, service tokens, device credentials and queued work separately. The script runs from the repository and requires no vault key.

For a broader review, run `node scripts/check-restored-grants.mjs rehearsal/state --full` before starting the recovered copy. Both databases must come from the same stopped recovery copy. The report prints counts only. Exit 2 means at least one item needs review. A healthy restored installation with an enabled Owner normally returns 2. Preserve a verified Owner login.

Use a real directory for the stopped copy. Both checks reject symbolic or hard links and special files in place of the databases they inspect or their SQLite journal, WAL and shared memory files. The full check runs SQLite integrity and foreign key checks on both databases before printing any counts. Allow time for a full read of each database. Exit 1 requires investigation even if a previous backup passed verification.

The full report counts files under `artifacts/` as `artifactFiles`, including browser observations and legacy screenshots. It checks file metadata without opening file contents or printing names. A missing or empty directory counts as zero. Links, special files or unreadable directories stop the review with exit 1. Keep the copy offline and investigate before proceeding.

The full report also counts transcripts, unattributed chats, images without a deadline, expired or malformed deadlines, images needing ownership review and shared observations. Review these even if the recovered vault unlocks. A count indicates data to review, not necessarily a fault. Keep the recovery copy offline until you confirm access, retention, historical backup custody and interrupted work. Do not paste raw evidence into issues or logs. Expiry in the active database cannot erase older snapshots or embedded content.

1. Compare enabled accounts with current authorization records. Review existing sessions, pending sign-ins and service tokens, including expired entries. Invalidate outdated access and rotate credentials before restoring connectivity.
2. Check pending or approved local tool requests, unfinished or quarantined playbooks, and incomplete delivery and worker jobs against the last confirmed actions. Verify outcomes before retrying any interrupted changes.
3. Review automatic missions and scheduled device automations before restoring network access. Check device credentials, discovery scope and backup settings separately. A zero count cannot establish that the deployment is safe to reconnect.

## Provider and network setup

For a custom OpenAI-compatible server, enter the API root including any required version path and optionally a key. List models before saving. Choose the API style supported by the gateway and select Omit for endpoints that reject temperature. Disconnect attached credentials before changing the endpoint. Use TLS for remote connections. Plain HTTP exposes credentials and conversation content in transit even when the browser supports the chat ID fallback.

Docker bridge networking limits broadcast visibility. Discovery requires named interfaces and explicit IPv4 network grants in Runtime settings. Upgrades without those grants default to disabled. Exclusions override grants, including whole ranges that overlap an excluded address. Multicast, packet collection and adapter discovery are skipped on partial interface grants. These checks restrict application work. Use network isolation to enforce egress boundaries for external adapters and redirects. Keep the test instance isolated. SSH command paths using strict host verification need independently verified host keys provisioned in the container, for example via a read-only system known-hosts file at `/etc/ssh/ssh_known_hosts`. A changed key requires investigation. Browser sessions using stored credentials require a trusted HTTPS target.

Backup now runs a trial restore before publishing the archive. Allow room for both the archive and a plaintext working copy in a private directory. Inspect for sensitive staging files after a forced interruption. A changing source, linked file, corrupt database or unverified WAL can prevent backup. The tool accepts trailing frames from identifiable earlier WAL generations and rejects ambiguous tails. Preserve the complete original, including WAL files. Retry from a cleanly stopped, verified copy. Never discard a WAL to bypass validation.

### Migrating a legacy Linux vault

Only the original Linux fallback format with a 32-byte key file is supported by this migration. Preserve the original volume and runtime identity before replacing a container. Run offline under the original service username, hostname and home directory with read-only access to the stopped state. Use a separate backup key as above and a fresh wrapping key in private storage.

```sh
umask 077
(set -C && openssl rand -hex 32 > new-vault.key) || exit 1
node tools/offline-state.mjs migrate-linux /mnt/state migrated backup.key new-vault.key
node tools/offline-state.mjs restore migrated/archive trial backup.key new-vault.key
```

Test `trial/state` in isolation with the new key mounted as the service wrapping key. Check credentials and record counts before switching. The source remains unchanged. Retain both key files separately from the archive. If identity verification fails or the vault uses a passphrase, preserve the original and stop migration.

## IPv6 and overlay inventory

In the initial release, a global Owner can [record addresses](api.md#dual-stack-inventory-annotations) for an existing device. Use a separate network label for each address space, especially when a physical network and an overlay reuse addresses. The label identifies an inventory record. It does not select a route or establish reachability.

Adding or removing an annotation leaves the primary device address and discovery settings unchanged. Active IPv6 and overlay management are deferred. Delegated site readers cannot view or change these annotations.

## Worker startup and interrupted playbooks

After an abrupt exit, a replacement worker waits for the previous leadership lease to expire. The lease lasts three scanner intervals with a minimum of 90 seconds. The default two-minute scanner interval gives a six-minute lease. Allow up to another 30 seconds for the next leadership check under normal conditions. Keep one replacement running and check readiness before retrying. Clearing the lease manually could allow overlapping work.

After enrollment, review pending work and discovery settings before enabling **Start background workers on server restart** in Settings. Restart one instance. An active Owner and initialized, unlockable vault are required for automatic startup. Check the `worker_startup` log entry and authenticated readiness. The default is on demand. Turning off startup does not halt running work or prevent manual operations. Discovery has a separate switch.

Allow the process time to stop. An in-flight lease may remain until expiry. If an interrupted playbook is quarantined, compare device state to the recorded intent and check the audit trail and rollback status. Do not assume the action failed. Only authorize a fresh run after confirming it is safe. A service recovery interrupted during verification can complete after a fresh, authorized running-state check if every execution step has a successful saved receipt. Missing mutation receipts or ambiguous outcomes require review. Recovery never repeats a mutation automatically.

## Service token rotation

Owners can set the service token in Settings under System. Use the least privileged role that supports the integration. Existing tokens retain Owner permissions on upgrade. New tokens default to ReadOnly. Changing role requires a fresh token. Generate a unique value with a password manager, keep it in a protected location and update clients when rotating. Only one token is active at a time. Never recycle an old value.

To move from token-only access to a restricted token, first confirm there is an active Owner account with working credentials. Switch to hybrid access, then sign in as that Owner in a separate browser session. Verify access before replacing the service token. Check the client role with `GET /api/auth/me`. To revoke without replacing, leave the new token field blank and choose **Revoke token**. Signing out of a browser clears its copy only.

Before enabling token-only access, verify an Owner token independently. Saving token-only mode ends all existing cookie sessions. Use the API token sign-in form on the access page to reconnect. Do not roll back by opening scoped-token state with an older image. Older versions treat every service token as Owner. Restore the matching pre-upgrade volume and review credentials before permitting client access.

### Public AMD64 review images

Use the signed digest from a successful publish-image job on main or the documented legacy review baseline. The package is `ghcr.io/djclark079/stewardess`. Each candidate has a `sha-<full commit>` tag. Verify the digest before deployment. The tag can exist before signing completes. Test that an unauthenticated client can pull the digest before updating Arcane.

On `main`, use a commit subject starting with `[public-amd64] ` for isolated preview or `[stable-amd64] ` for stable. Both require the [release risk policy](stewardess/RELEASE_RISK.md). The workflow validates approved build inputs, tests and scans the exact candidate before registry login, then signs and verifies the digest, SPDX inventory and channel-specific build record. A failed signing job may leave a registry tag. Deploy only a verified digest.

Squash merges default to the PR title and a blank description. Keep the release prefix in the title and leave the description blank so earlier [CI skip instructions](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-workflow-runs/skipping-workflow-runs) stay out of the merge commit. GitHub automatically deletes eligible source branches after merge. After merging, confirm that CI started for the new commit on `main`. If GitHub skipped the workflow entirely, there is no run to retry. Use a follow-up PR with a clean release message and review the new tree before approval.

If validation passes but fleet replay and publication both show **Skipped**, check the merge commit subject on `main`. Rerunning a commit without a release prefix will skip those jobs again. To request a preview, open a follow-up PR with `[public-amd64] ` at the start of its title and preserve that prefix when squashing.

PR updates run validation once. The merged commit gets its own Linux AMD64 build from approved Git blobs. On release commits the two-day fleet simulation runs in parallel with validation. Both jobs must pass before publication. Validation and publication each generate their own inventory and run Grype. Only the vulnerability database is cached between scans. Grype checks for updates and the risk policy rejects invalid databases or those older than five days. Only release commits transfer the tested image to the protected publishing job. Approve within one day of upload. If the artifact expires, rerun the entire workflow. Before registry login, the publisher verifies the archive checksum, image ID, platform, revision and runtime fingerprint, then repeats the inventory and risk review.

The pinned Ubuntu 26.04 preview requires the `main` workflow identity and the `preview` channel. For a stable release, explicitly request `stable`. The two-argument form is only for legacy images signed on the review branch.

Review the staged diff and run `python3 tests/docker/release-context.py` on the release commit before pushing. Keep personal files, operator settings, credentials, the private assessment and backups outside the checkout. Automated checks catch common mistakes but cannot recognize all private content in valid source code. Never publish a running container snapshot.

For the checked-in review baseline, run these commands from the repository root with Docker Compose, Python 3 and Cosign installed. Before pulling, the script checks the workflow identity on the signature and both attestations. Each verified build record must identify the expected digest, source revision, workflow and Linux AMD64 platform. The check validates the run URL and inventory hash format. It does not recompute the inventory hash from the SPDX attestation. It compares the image platform and source revision to the expected values. For a new candidate, supply the digest reference and full source revision from its successful release run.

```sh
ref=$(docker compose -f compose.review.yml config --images)
revision=$(sed -n 's/^x-review-revision: "\([a-f0-9]*\)"$/\1/p' compose.review.yml)
sh scripts/verify-review.sh "$ref" "$revision" preview
```

In Arcane, retain the existing project, vault mount, loopback ports and volume. Replace the local image reference with that exact digest and omit the build block. Remove `pull_policy: never` for registry pulls. Keep the previous digest and verified backup for rollback.

### Package review

Development and candidate builds report aggregate package risk. A release requires current private decisions for all critical, high, unknown and known-exploited IDs. Stable also requires explicit review of application and recovery evidence. See the [private review procedure](stewardess/RELEASE_RISK.md#private-review-procedure). The standalone `scripts/review-packages.py` command summarizes older reports only. It cannot authorize publication.

### OpenAI-compatible provider profiles

In Settings, select the API and reasoning effort supported by your provider. For a Chat Completions alias, choose the token field the server expects. Responses uses `max_output_tokens`. The profile preserves the requested limit. Automatic temperature is omitted for custom endpoints and for explicit reasoning effort. A forced temperature still depends on what the provider SDK emits.

Manual API key saves stage a version in the vault before committing the reference with the profile. Disconnect removes all stored versions for that provider, including any left behind by an interrupted save.

Checkboxes specify which kinds of requests the endpoint accepts. Uncheck unsupported features to stop incompatible requests locally. Chat requires streaming and often tools. Disabling structured output can prevent planning and classification. A successful model list only verifies model discovery. Run a synthetic chat before using a new profile. Settings apply to the compatible provider, including its other aliases.

### Confirming playbook decisions

Open the review card in device chat or go to Jobs > Pending. Check the target and steps before choosing Approve or Deny. A natural-language response can display the review card. Telegram directs you back to the app. Neither channel records a decision from message text. Authenticated API clients with operate permission can still decide through the approvals endpoint.

### Chat screenshot retention

Runtime settings control how long new chat screenshots remain available. The default is 30 days. Set zero to stop saving new images. Changing this setting leaves existing deadlines unchanged. Images saved before the feature have no deadline and remain until their chat is deleted. Review legacy filesystem artifacts separately using the full recovery report on an isolated copy.

Expired screenshots become inaccessible immediately. The coordinator and subsequent image saves remove expired rows in batches. Logical deletion does not erase database pages, WAL files or previous backups. Protect and retire those copies separately.

### Recovering a passphrase-era vault

Preserve an independent backup of the stopped installation and mount the original read-only. Use a private working directory. Supply the exact UTF-8 bytes of the known original passphrase in a protected regular file (mode 0600, no added newline) outside the volume. Keep the fresh wrapping key separate. Never put the passphrase on the command line.

```sh
umask 077
(set -C && openssl rand -hex 32 > new-vault.key) || exit 1
node tools/offline-state.mjs recover-vault /mnt/legacy recovered /run/secrets/old-passphrase new-vault.key
```

The tool authenticates the original, encrypts the contents under a fresh data key, and verifies the result before publishing the two files in `recovered/vault-only`. Mixed formats and incorrect passphrases stop recovery. The older `state.json` and `steward.db` layouts require separate migration. Keep the original installation offline and review credential references in an isolated copy before use. Never overlay these files on a running installation or another vault.

Full backup and restore also check SQLite foreign keys. If either database contains orphaned references, preserve the complete source and investigate on a copy.

### Changing identity provider credentials

Back up the vault and databases together before upgrading. When changing an OIDC issuer or client ID, or an LDAP server or bind DN, replace the saved credential or explicitly clear it with JSON null in the authentication settings API. An omitted credential stays unchanged.

New credentials are staged under distinct encrypted vault entries. One SQLite transaction selects the matching settings and entries. If a save loses authorization or another save wins, reload before retrying. A crash or failed cleanup may leave unused encrypted entries. A successful response with `cleanupComplete` false means the new settings are active and old entries could remain. Revoke old credentials at the identity provider. Restore the complete pre-upgrade snapshot when downgrading.

### Operator-held backup recovery key

On a trusted offline workstation outside the repository, run the following in a new private directory. Keep the private key in protected operator storage. Export only the public file to the application host. Record its SHA-256 fingerprint independently.

```sh
umask 077
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out recovery.pem
openssl pkey -in recovery.pem -pubout -out recipient.pem
openssl pkey -pubin -in recipient.pem -outform DER | openssl dgst -sha256
```

The public backup command takes the 64 hexadecimal fingerprint characters as its last argument. Use a quiescent source. Each backup uses a fresh AES key wrapped with RSA-OAEP and SHA-256. Trial restoration uses temporary local storage. Keep the original vault wrapping key separately protected as well. Recovery requires **both** that wrapping key and the private recovery file.

```sh
node tools/offline-state.mjs backup-public SOURCE NEW_DIRECTORY recipient.pem VAULT_KEY_FILE FINGERPRINT
node tools/offline-state.mjs restore-private NEW_DIRECTORY/archive NEW_RESTORE_DIRECTORY recovery.pem VAULT_KEY_FILE
```

Use a trusted, isolated recovery machine, a private key file with mode 0600 and an unused restore path. Verify the restored databases, evidence and vault before promotion. Keep the archive store access-controlled. Anyone with the public key can construct a new archive, so protect against substitution and deletion separately. Retain older recovery keys while their archives are needed.

### Scheduled backup operation on Linux AMD64

Backups default to disabled. Mount a dedicated writable directory at `/backups` with access for UID 1001 and mount only the public recipient file read-only at `/run/secrets/steward_backup_public`. Keep the existing vault wrapping key mount. Use private temporary storage at `/tmp` with enough space for a complete trial restore. Protect it against access by other users and clear abandoned verification directories after an interruption.

After testing recovery with disposable data, an Owner can [enable the schedule](api.md#scheduled-backups). The first attempt runs within a minute when an active Owner exists. The scheduler runs independently of network workers. Scheduled runs pin overlapping SQLite read transactions for state and audit. Normal database writes can continue. Database replacement and changes to vault files or evidence invalidate the attempt. Keep temporary space available for both database copies and a trial restore. Use private, ephemeral container storage for `/tmp` and discard it after a forced shutdown. Offline commands still require stopped writers. Failed attempts retry after 15 minutes. A 30-minute timeout bounds each attempt. A verified status means a trial restore passed using the in-memory archive key. Separately rehearse operator recovery with the private key.

Monitor lastVerified and free space. Timestamps in lastRun are Unix milliseconds. The run ID names the backup directory. Only completed archive subdirectories are recovery candidates. No automatic deletion occurs. Use separate storage retention and immutable copies. A continuously busy source may require a planned offline backup.

### Worker handover

Allow at least ten seconds for normal container shutdown. On SIGTERM or SIGINT the worker stops taking jobs and waits up to eight seconds for active background tasks and protocol cleanup. If time runs out, a successor must wait for the SQLite leadership lease to expire. A process ID from another container does not prove its worker stopped. A hard exit can interrupt external work. Check uncertain results before approving a retry. Notification delivery remains at least once.

### Interrupted playbooks

Queued playbooks recheck the target and approval before each operation and persist progress on either side of dispatch. A waiting read resumes in its recorded phase. A rollback wait never restarts the failed forward action. Failed rollbacks, inconsistent checkpoints and uncertain interrupted work require review. For an interrupted service recovery, look for a running or unknown readback in the quarantine audit entry. The worker attempts this check only while the original scoped verification is still authorized. A running result cannot identify what caused the recovery. Inspect the last saved receipt, independently verify device state, and authorize a fresh run if needed. A receipt alone cannot confirm the final state of an external device.

### HTTPS viewer proxy

For direct access the browser connects to the same host on the next port, such as 3011 for port 3010. For a single external HTTPS port, proxy `/steward-viewer/` to the loopback bridge on port 3011, stripping the prefix and preserving the query and WebSocket upgrade. Disable access logs on that path. Keep the upstream bridge private. Enable the same-origin viewer option in System settings only after configuring the proxy. Change the upstream ports to match the host mappings of your installation. Proxy the main application separately with response buffering disabled for streaming routes.

### Pinned upgrade baseline

[compose.review.yml](../compose.review.yml) pins the signed Linux AMD64 review image by digest for disposable upgrade exercises. Keep this preview isolated pending stable release review. Use a separate project with an unused loopback port and a disposable vault key on an isolated host. Follow the signature verification procedure above using the image printed by `docker compose -f compose.review.yml config --images`. This Compose file leaves desktop access, packet capture and backup storage disabled. The image still includes packet capture tools. Never start this image on state already migrated by a newer version.

### Remediation compatibility and limits

The following contracts describe built-in definitions and synthetic runtime checks. Device certification is pending. Keep unattended changes off until the exact workflow has passed an isolated rehearsal with the intended account.

| Surface | Evidence required for service recovery | Failure behavior |
| --- | --- | --- |
| Linux systemd over SSH | Before restart, `failed` or `inactive`. After restart, `active`. | Unconfirmed recovery goes to operator review |
| Windows service over WinRM | Before restart, `Stopped`. After restart, `Running`. | Unconfirmed recovery goes to operator review |
| Docker | Before restart, `false`. After restart, `true`. | Unconfirmed recovery goes to operator review |
| HTTP appliance | No generic service recovery contract | Verify any exported backup independently |
| SNMP | No built-in service recovery definition | Observation only for this matrix |

The service checks ignore surrounding whitespace and case. A successful process exit alone cannot establish recovery. Missing or ambiguous preflight output prevents a restart. Replace older queued service plans with fresh requests. A failed recovery goes to quarantine because even a prior stopped state cannot establish that stopping the service now is safe. Review current health and the original change before taking further action. A successful retry, cleanup command or certificate query still requires independent outcome verification.

### Worker diagnostics

Settings offers a worker log level. The runtime API stores `workerLogLevel` in SQLite. The default `warn` includes leadership loss and incomplete drain warnings, `error` keeps only failures, and `info` adds lease acquisition and cleanup events. These levels apply to the background coordinator. Its structured console records use fixed event, lane and failure categories. Scanner and agent run failures retain a category instead of raw exception text. Audit records remain independent of this setting.

### Broker credential migration

HTTP broker requests require a single HTTPS scheme, verified TLS and an IPv4 device target. For an existing HTTP API credential, re-enter its secret for the intended device and port. Credential creation derives the site and HTTPS origin from inventory. Set `scopeJson.httpsPort` through the credential API for a non-default port. The default is 443. A device move or address change requires new authorization. Existing unbound entries cannot be used by this broker. The HTTP broker rejects redirects as successful proof and blocks header overrides for identity, cookies and transport framing.

Protocol broker credential selection excludes invalid and pending records. A provided credential requires an explicit validation context. SSH stops after an authentication rejection. Check the selected adapter, account and trust settings before retrying.

Each viewer bootstrap grants one WebSocket upgrade for up to 30 seconds within the active lease. The reverse proxy must preserve the exact query string and forward upgrades to the same Stewardess process. Disable query logging for both viewer paths. Reconnect requests a fresh bootstrap with the existing viewer grant. After its expiry request a new grant. The handshake check does not itself disconnect established sockets.

### Discord bot delivery

This feature requires a build containing the Discord changes. The pinned preview predates them.

1. Create a dedicated bot in the [Discord Developer Portal](https://discord.com/developers/applications). Install it on your server. Limit it to View Channel and Send Messages in a private operations text channel. Leave privileged intents and administrator permissions off.
2. Enable Discord Developer Mode and copy the channel ID. Sign in to Stewardess as an administrator over HTTPS, then open **Gateway → Discord**.
3. Choose **Briefings and pending approval reminders** or **Incident and approval alerts**. Enter the numeric ID and bot token, then save. Repeat for both if needed. Each destination has an independent vault entry. Reports can contain operational details visible to everyone in that channel.
4. Use **Send Briefing** on the saved binding to request an actual report. Alerts are event-driven. Delivery needs an active worker. Use **Jobs → Pending** for decisions. No inbound Discord commands, public listener or Telegram account are required.

Disable a destination to suspend sends. Delete it and create another to replace a gateway token or change channels. Remove every copy and reset the token in Discord if compromised. Acknowledgement loss can still cause duplicate messages. Long messages are shortened and links and automatic mentions are suppressed.

### Notification destinations

Configure the final HTTPS webhook URL directly. HTTP and redirects are disabled. Keep secrets out of URL parameters and configuration headers. Use the dedicated vault secret field. Create a separate channel for a new destination or clear the original secret before editing its target. Delivery errors record HTTP status or a generic transport failure. Inspect the receiver separately for further details.

Browser observations use a bounded HTTP response and reject redirects. Optional screenshots render a static viewport offline with scripts, external assets and service workers blocked. Login pages that require JavaScript may look incomplete. Treat screenshots as sensitive evidence.

### Packet capture opt-in

The single AMD64 image includes tshark. Packet capture starts disabled even if an older release saved its former default of enabled. After upgrading, review the authorized interfaces and exclusions before explicitly enabling packet intelligence in runtime settings. The app drops all capabilities. For a source deployment, add the optional overlay with `docker compose -f docker-compose.yml -f compose.capture.yml up -d --build` only on an authorized network. The legacy pinned image predates the worker. Upgrade the app and worker together before using the overlay. Recreate the worker when replacing the app container.

The worker uses the same AMD64 image, shares the app network namespace and a restricted Unix socket, and has no app volume or vault key. Only this optional worker receives NET_RAW and NET_ADMIN for dumpcap. These permissions can affect the shared network namespace. It has a read-only root, 384 MiB memory limit, half a CPU and a 32-process limit. Do not use host networking or mount the Docker socket. Without the worker the new container returns no capture results. Native development still uses the local tool and lacks this container isolation.

Both scheduled and assistant requests require packet intelligence enabled and full grants for attached private IPv4 interfaces. The first configured attached interface is passed explicitly. An interface can carry other traffic. Only grant an entire interface you are authorized to observe. Review that interface before enabling capture. A detected scope change aborts the request and discards its result.

### Previewing discovery changes and revoking device access

Use **Preview coverage without scanning** in Settings before saving interface and IPv4 rules. The preview compares draft settings against the interfaces visible inside the current container. It sends no traffic and grants no authority. A bridge or rootless deployment can see a different network from the host. Use an authorized placement on the intended network. A partial grant keeps collectors that require all attached networks disabled.

Disable discovery and save to stop accepting results from the current cycle. Saving settings immediately rechecks active guards in the same process. Other processes recheck periodically. Some in-flight transports can finish before their timeout.

In device credentials, **Revoke approval** disables the selected legacy MQTT, WinRM or Telnet transport for future use without deleting its password. A changed credential must be reviewed again. Close established sessions separately. Edit the credential and validate its settings before using it again.
