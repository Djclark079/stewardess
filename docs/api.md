# API Guide

Steward exposes JSON APIs for inventory, operations, settings, autonomy, and remote access.

## Principles

- DB-backed configuration only
- explicit resource-oriented endpoints
- durable job handoff for long-running work
- live state over SSE patches

## Core endpoints

### Health and state

- `GET /api/health` returns public liveness only (`{"ok":true}`). Use authenticated `GET /api/vault` for vault status.
- `GET /api/ready` requires Admin or Owner. It checks both SQLite connections, vault unlock and long-running work. A 503 indicates a failed check. Use the request ID for troubleshooting. The `workers` field reports `active` for an unexpired leader lease, `on-demand` when idle with boot startup disabled, or `unavailable` when startup is configured but no lease is current. The last condition returns 503. Check `leaderUpdatedAt` and recent job outcomes separately. The queue includes `overduePending` (at least five minutes past the scheduled time) and `oldestPendingDelayMs`. Overdue work returns 503 with `queue-overdue` in `reasons` when a leader is active. An idle on-demand instance reports the backlog without failing that check. Future retries contribute no delay.
- `GET /api/state`
- `GET /api/state/stream`
- `POST /api/agent/run` returns 403 while `discoveryEnabled` is false (the default).

### Sign-in and chat images

- Login and Owner bootstrap return 429 with `Retry-After` in seconds when throttled. Cross-site browser submissions to login, logout and bootstrap return 403.
- Updating authentication settings or the service token requires Owner authority. Token-only mode requires an Owner token. Session-only mode requires an enabled Owner account.
- `POST /api/settings/auth-token` accepts a fresh `token` of 16–256 visible ASCII characters without spaces and an optional `role` of `ReadOnly` (default), `Auditor`, `Operator`, `Admin` or `Owner`. Send `{"token":null}` to revoke it. A 409 indicates a conflict such as reuse of the current token or loss of the last Owner access path. The response exposes `apiTokenRole` and `apiTokenEnabled`. No secret or digest is returned.
- Optional `expiresAt` accepts an ISO 8601 timestamp with timezone on rotation. The server returns `apiTokenExpiresAt` in UTC and rejects authentication at or after that instant. Omission creates a non-expiring credential. Expiring tokens require a separate active Owner and cannot enable token-only mode.
- Send either `Authorization: Bearer <token>` or `x-steward-token`. A request with an authorization header never inherits the session role. Revocation closes the state stream on its next authorization check. It does not cancel work already dispatched.
- `GET /api/chat/artifacts?path=<id>` returns the image only to the creating principal. Missing and inaccessible images return 404 to authorized callers. Legacy file paths require Owner authority.
- Runtime settings include `startWorkersOnBoot` (default false). Changes govern the next process start.

### Devices and inventory

- `GET/POST /api/devices`
- `GET/PATCH /api/devices/:id`
- `GET /api/devices/:id/findings`
- `GET/POST /api/devices/:id/credentials`
- `GET/POST /api/devices/:id/assurances`
- `GET/POST /api/devices/:id/workloads`
- `GET/POST /api/devices/:id/widgets`
- `GET/POST /api/devices/:id/automations`

### SSH credentials and key replacement

The P0 review build requires administrator authority on credential routes. For `ssh` and `powershell-ssh`, send `accountLabel`, `secret` and `scopeJson.sshHostKey` to `POST /api/devices/{id}/credentials`. Supply a verified OpenSSH SHA256 fingerprint without base64 padding. Optional `scopeJson.sshPort` is an integer from 1 through 65535 and defaults to 22. The server derives the site and origin from inventory. Use PATCH on an existing unpinned entry with a fresh password to enroll it.

For a replacement at the same endpoint, use `POST /api/devices/{id}/credentials/{credentialId}` twice.

1. Send `{"action":"check-ssh-key"}`. The response contains `origin`, `previous`, `replacement` and `updatedAt`. No password is sent to the host. Stop if the fingerprints match.
2. Verify the replacement independently at the server console. Only after explicit approval, send `action` set to `approve-ssh-key` and the exact `previous`, `replacement` and `updatedAt` values. Omit `origin`. The server checks the key again and returns `{"approved":true}` on success.

A 409 requires fresh review. Never automatically retry approval. PATCH cannot replace an enrolled SSH pin. Approval neither executes a command nor marks the password validated.

### Legacy device transport approval

The P0 review build stores transport authorization on each MQTT, WinRM and Telnet credential. Use the device credential POST or PATCH route with `scopeJson.transportMode` and `scopeJson.transportPort`. Verified TLS is the default for MQTT and WinRM. Telnet starts disabled.

| Mode | Behavior |
| --- | --- |
| `verified` | Enforce TLS certificate verification. Default ports are 8883 for MQTT and 5986 for WinRM. |
| `unverified` | Use TLS without server certificate verification. MQTT and WinRM only. |
| `plaintext` | Connect without TLS. Default ports are 1883 for MQTT, 5985 for WinRM and 23 for Telnet. |
| `disabled` | Deny use of this credential. |

Both insecure modes require a fresh `scopeJson.acknowledgeInsecure` boolean set to true. The server records a 30-day `legacyUntil` deadline, derives the endpoint from inventory and discards the acknowledgement. Clients cannot set the deadline. Re-enter the password for a changed endpoint or account. To revoke, PATCH the existing credential with mode `disabled` and its current port. A transport flag in an operation cannot grant this permission.

### Incidents and approvals

- `GET/PATCH /api/incidents`
- `GET /api/approvals`
- `POST /api/approvals/:id`
- `GET/POST /api/playbooks/runs`

### Settings and auth

- `GET/POST /api/settings/runtime`
- `GET/POST /api/settings/system`
- `GET /api/settings/history`
- `GET /api/auth/me`
- `POST /api/auth/bootstrap` requires the server-side one-time setup `code`, `username`, `password` and optional `displayName` in JSON. Fetch `GET /api/auth/me` to initiate eligible enrollment.
- `POST /api/auth/login`
- `POST /api/auth/logout`

### Packs and autonomy

- `GET/POST /api/packs`
- `GET/PATCH/DELETE /api/packs/:id`
- `GET/POST /api/packs/signers`
- `GET/POST /api/missions`
- `GET/PATCH /api/missions/:id`
- `GET /api/investigations`
- `GET/PATCH /api/investigations/:id`
- `GET /api/subagents`
- `GET/PATCH /api/subagents/:id`

### Chat and remote access

- `POST /api/chat`
- `GET/POST /api/remote-desktop/sessions`
- `GET/POST /api/devices/:id/remote-terminal`

## Live updates

`/api/state/stream` emits SSE patch events. The client should:

1. load the full snapshot from `/api/state`
2. subscribe to `/api/state/stream`
3. merge incoming section patches into the last known state

## Compatibility

Steward does not guarantee long-term stable API versioning yet. The current API is intended for the bundled UI, local tooling, and early integrations.

## Provider drafts and sessions

Admin or Owner can POST JSON to `/api/providers/models` with `provider`, optional `baseUrl` and optional `apiKey`. This validates model listing without saving a draft. Supply the API root without embedded credentials, query or fragment. Save through `POST /api/providers` with the chosen model. Compatible providers accept `temperatureMode` (auto, omit, send) and `apiStyle` (chat, responses). A credential-bound endpoint change can return 409. Disconnect first.

Use the session cookie or Authorization header for state streams. Query-string tokens are unsupported. Remote terminal and credential endpoints require Admin or Owner. Chat can list credential metadata. Use the device credential form to enter secrets.

## Chat session access

Chat routes require operate permission. Session creation takes its identity from authentication. Requests for inaccessible IDs return 404, including send and cancel. Only Owners can link gateway threads.

## Delegated site inventory

Owners can use `/api/sites/{id}/grants` for an existing site. POST accepts `{"role":"ReadOnly","hours":24}` or the Auditor role, with a lifetime of 1 to 720 whole hours. The 201 response contains the generated token once. GET lists grant metadata. DELETE accepts `{"grantId":"<uuid>"}` and revokes it. Issuance and revocation create audit events. A DELETE response of 202 with `revoked: true` and `auditPending: true` means access has already ended. The coordinator retries the pending audit entry. With idle workers, repeat the same DELETE after restoring audit storage. A completed retry returns 200. If another worker already recorded it, confirm revocation in GET and check the audit log. Use HTTPS and store the returned token in a credential manager.

Send only the site token using the Authorization Bearer scheme to GET `/api/sites/{id}/inventory`. ReadOnly returns device ID, name, type, status and last contact. Auditor adds autonomy tier and last change time. The route returns 404 for invalid, expired, revoked and wrong-site tokens. Session-only authentication disables these tokens. Site grants do not create global accounts or permit mutations.

## Chat delivery receipts

A chat send can include a UUID `deliveryId`. When the user message is persisted, its metadata contains that ID. Reusing a recorded ID within the same conversation returns 409. After a connection loss, reload the conversation and check for that user receipt before resending. Receipt confirms storage only. Verify pending actions separately.

### Device policy

Only an Admin or Owner can supply `environmentLabel` (prod, staging, dev, lab) or `autonomyTier` (1, 2, 3) on `POST /api/devices` or `PATCH /api/devices/{id}`. Omit both fields for ordinary inventory edits. Existing devices without a classification and newly discovered devices use production safeguards. Review these defaults before enabling automation. After upgrading, issue fresh approvals for pending work. A change to the device environment invalidates prior authorization.

### Pausing a provider

Send `{"provider":"custom","enabled":false}` to `POST /api/providers` to pause the provider without requiring a successful model lookup. If it was the last enabled provider, no provider is automatically selected on restart. New model requests to a disabled provider are rejected. This action preserves saved credentials and does not cancel calls already in progress. Use Disconnect to remove local credentials. Revoke access at the upstream provider separately when required.

### Scheduled backups

Only an Owner can use `/api/settings/backups`. GET returns the current policy, version, effective time and last run. For historical policy only, supply `asOf` as an ISO UTC timestamp. POST takes the version read from GET and an entire replacement policy. Reload on HTTP 409.

```json
{"version":0,"policy":{"enabled":true,"intervalHours":24,"recipientSha256":"REPLACE_WITH_64_LOWERCASE_HEX_CHARACTERS"}}
```

Use a whole interval of 1–168 hours. To stop future runs, send the current version and `{"enabled":false}` as the policy. Running jobs finish normally. The API accepts no paths or private key material.

Approval decisions return a server-generated `X-Request-Id` even on errors. Use it to correlate browser failures with the decision audit record, queued job and playbook evidence. After a server error refresh the run before trying again. The decision may already be durable.

Runtime discovery settings include `discoveryAllow` and `discoveryExclude` arrays of canonical IPv4 CIDRs plus `discoveryInterfaces` containing interface names visible to the server. Enabling requires an allowed network and interface. Each list accepts up to 128 entries. No new network is contacted by saving settings. Existing work can continue while queued work checks the current scope.

The administrator readiness response includes process-local provider observations from monitoring, adoption and discovery. A zero observed count means unknown. Counts reflect the latest result per provider since process start and may be stale. Provider failures do not stop core monitoring. Backup status describes the current policy version, with the last successful archive check across versions in Unix milliseconds. Use `backups.currentPolicyVerifiedAt` to check the current schedule. A null value means there is no confirmed success for that version. `nextDueAt` is the next eligible attempt or running claim expiry, in Unix milliseconds. `overdue` turns true after one additional scheduler minute. These diagnostics leave the monitoring service available during a backup failure. A verified archive still requires an independent recovery rehearsal.

Delegates can request `GET /api/sites/{id}/inventory?view=summary` for total, online, offline and staleOrInvalid counts in one site snapshot. The last count overlaps status counts and includes observations older than five minutes, missing or invalid times and future timestamps. Both views record the grant ID, site, role and view before returning data. If recording fails, the endpoint returns 503 without inventory.

### Dual-stack inventory annotations

Only global Owners can use `/api/sites/{id}/addresses`. GET lists annotations. POST accepts an existing site member's `deviceId`, a lowercase `network` label and a literal `address`. DELETE takes the annotation `id` returned on creation. Use distinct labels for overlapping physical and overlay networks. IPv6 spellings normalize to one address per site and network. Zone suffixes, mapped IPv4, unspecified addresses, CIDRs and hostnames are rejected. Conflicting assignments return 409. Remove a stale assignment before reassigning it.

For one inventory record, use GET with `?deviceId=a&network=overlay&family=6`. Supply all three fields once. Family accepts 4 or 6. A missing match returns 404. Multiple matches return 409 until you include the matching `addressId` from the unfiltered list. Unknown or repeated fields return 400.

Annotations do not change device identity, primary addresses, routing, discovery permissions or adapter targets. Site inventory grants cannot access them. Successful changes record the acting principal and resource identifiers in audit. Removing a device or site removes its annotations.

Current `GET /api/settings/runtime` responses include a passive `discoveryPreview` for saved rules. `usableIfEnabled` indicates an intersection with an attached private IPv4 interface after exclusions. `allAttachedIfEnabled` indicates full coverage of the detected private IPv4 interfaces. These flags do not test reachability or start workers. Historical responses omit the preview. Manual dispatch rejects an empty effective grant.

### Delegation limits during review

Use a single credential header. Requests carrying both Authorization and X-Steward-Token cannot authenticate to protected routes, even with a session cookie. Both inventory views recheck grant validity and device membership in one SQLite snapshot after audit recording succeeds. A concurrent site reassignment therefore takes effect before a delayed response is populated. Delegates have no access to addresses, credentials, configuration changes or remote operations. Expanding these permissions requires independent isolation review.

## Discord destinations

POST to `/api/gateway/bindings` with `kind` set to `discord`, a name, a numeric channel ID string in `target` and the bot token in `botToken`. Discord bindings are outbound only. PATCH supports name and enabled changes. Recreate a binding to change its destination or credentials. For event alerts use `/api/notifications/channels` with the same kind and target, an `eventKinds` list and the token in `secret`. Leave `configJson` empty. Never place bot tokens in URLs or names.

## Notification channel settings

For `/api/notifications/channels`, use a direct HTTPS webhook URL without credentials, query or fragment. Paths are stored in SQLite, so use a nonsecret endpoint. Responses show only its origin. Omit target on PATCH to preserve the path. Put credentials in `secret` for vault storage. Webhook `configJson` accepts only `secretHeaderName` (Authorization by default, X-API-Key or X-Auth-Token) and `secretHeaderPrefix` (Bearer followed by a space by default, Basic followed by a space or an empty string). Telegram accepts only a positive integer `messageThreadId` or its decimal string and boolean `disableNotification`.

Delivery stops for unsupported legacy options or invalid webhooks. Replace the entire configJson, rotate any credentials previously in settings and create a new destination if necessary. Old records and backups may still contain the previous values.

Queued alerts are bound to their original destination, credential reference and delivery options. Drain the queue before upgrading or changing these settings. Jobs created before this binding was introduced or targeting changed destinations fail closed. Review failed deliveries for alerts requiring manual follow-up.

Webhook retries repeat the delivery UUID in the `Idempotency-Key` header. The `sentAt` field records when the delivery was queued and remains stable across retries. Receivers should deduplicate by that key. Telegram and receivers that ignore the key can still show duplicates after a lost acknowledgement.

## Site revocation recovery

Global Owners can check `GET /api/sites/revocations` for the pending count and oldest pending time, including deleted sites. POST to the same endpoint with no body to retry up to 32 outstanding audit writes when workers are idle. A 202 means another batch remains, 503 means a write could not be confirmed, and 200 means the retry queue is empty. Access remains revoked throughout. The 20,000-event audit window now retains the most recently inserted records so late arrivals keep their original timestamps without immediate eviction.

## Notification permissions and content

Admin and Owner can read and manage notification channels. Auditor, Admin and Owner can read delivery history. The history API omits message bodies and replaces historical error text with a generic failure summary. New notifications mask recognized credential patterns, remove HTTP links and limit the title and body to 256 and 3,000 characters. Only device ID, action class and expiration are eligible metadata. Free text can still contain sensitive information. Use trusted destinations and avoid sensitive names and summaries.

Channel writes recheck administrator access and compare the saved channel after staging a replacement secret. On 409 reload the channel before making a new decision. A credential change also invalidates pending deliveries bound to the previous reference. Clearing and replacing a secret in one request is invalid. A cleanup warning means the settings change committed but a retired vault entry may remain. Rotate the retired credential at its issuer.

### Background request tracing

Successful manual scanner, mission and briefing requests return a server-generated UUID in `X-Request-Id` and `requestId`. Check `started` or `queued` before assuming a new job exists. A duplicate request has its own audit entry and does not replace the original job's reference. Approval requests retain their own request IDs.

Worker audit actions include the request ID, job ID and attempt. Child jobs inherit the request ID and retries retain it. At worker log level `info`, filter structured logs by request ID for queue acknowledgements. A retry emits a warning. A queue acknowledgement records completion of processing, which can include a denied or quarantined operation. Check the operation evidence for the outcome.

An administrator can POST `discoveryAllow`, `discoveryExclude` and `discoveryInterfaces` arrays to `/api/settings/runtime?preview=1` for a read-only assessment of the draft. The response includes `usableIfEnabled`, `allAttachedIfEnabled` and `reasons`.

To withdraw an insecure transport approval, POST `{"action":"revoke-legacy","updatedAt":"<current credential timestamp>"}` to `/api/devices/{id}/credentials/{credentialId}`. A stale or ineligible request returns 409.
