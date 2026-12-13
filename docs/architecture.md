# Steward Architecture

Steward is a self-hosted IT operations control plane for small networks. It combines continuous discovery, a durable local control plane, graph-backed state, policy-gated remediation, and a conversational operator interface.

## Core model

Steward runs as a local-first system:

- SQLite stores product state, graph projections, settings history, runtime leases, missions, approvals, and audit metadata.
- A separate audit database stores durable jobs and append-only audit events.
- The vault stores credentials and provider secrets encrypted at rest.
- The UI and JSON APIs are served from the same Next.js application that hosts the control plane.

## Request identities

The API guard selects either a user session or a service credential. Explicit authorization headers suppress cookie fallback. One service token is active at a time. SQLite stores its digest, role and identifier in the same transaction as the authentication settings history entry. Only the role and enabled flag enter that history. A replacement receives a new identifier. Chat image ownership and approval decisions use the identifier to distinguish token generations.

The state stream checks authorization before each patch. Approval decisions and token changes check the caller again after reading the request. These checks cannot undo an action already dispatched. See [service token rotation](operator-guide.md#service-token-rotation) for upgrade and rollback considerations.

## Control plane

The runtime is organized around durable jobs instead of timer-bound inline work.

- `scanner.discovery` drives discovery and inventory refresh.
- `monitor.execute` and `agent.assurance` drive assurance evaluation.
- `agent.wake` drives periodic agent review.
- `playbook.execute` drives queued remediation after policy approval or auto-allow.
- notification delivery runs through durable jobs as well.

This makes monitoring, remediation, and notifications resumable and observable from the same queue model.

## Discovery pipeline

Steward combines passive and active discovery:

- passive observation from ARP, mDNS, SSDP, packet hints, and browser observation
- active ICMP and nmap sweeps
- reverse DNS and service fingerprinting
- protocol negotiation for SSH, WinRM, SNMP, HTTP(S), MQTT, WebSocket, SMB, WMI, PowerShell-over-SSH, RDP, and VNC-backed remote access

Discovered devices are persisted with evidence, services, management surfaces, and graph relationships.

## State model

Steward persists both relational state and graph projections.

- devices, incidents, recommendations, approvals, playbook runs, missions, investigations, adapters, widgets, and settings live in relational tables
- graph projections map devices, sites, subnets, services, workloads, assurances, access methods, and profiles into nodes and edges
- graph node and edge versions preserve temporal history for change review and incident context
- metric series and metric samples persist time-series evidence for latency and assurance scoring

## Learn and diagnosis layers

Steward's learn phase records time-series samples and updates baselines:

- device latency is recorded as a metric series
- assurance outcomes are recorded as a metric series
- latency anomalies are routed into findings and incidents when the sample materially exceeds historical bounds
- graph versions and metric samples provide evidence for "what changed" and "what was abnormal"

## Streaming model

The initial state loads from `/api/state`. Live updates then use section-based SSE patches from `/api/state/stream`.

- the server computes cheap per-section revisions
- only changed sections are hydrated and streamed
- the client merges patches into the last full state

This replaces the previous full-state JSON push loop and reduces unnecessary reads and wire churn.

## Policy and remediation

Playbooks are deterministic remediation units with:

- typed action classes
- policy evaluation
- approval TTLs and escalation
- verification steps
- rollback steps
- failure quarantine

Approved or auto-allowed runs are queued onto the durable job plane and executed by the control plane worker.

## Extensibility

Steward supports two extension surfaces:

- adapters for discovery, control, and tool-backed operations
- packs for operational knowledge and reusable policy/runtime assets

Packs can contribute subagents, mission templates, workload and assurance templates, findings, investigations, playbooks, reports, gateway templates, adapters, and tools.

## Public release posture

Steward is designed for:

- single-site deployments first
- local operation without cloud dependency
- DB-backed configuration only
- auditable actions and durable state transitions

Product behavior must not depend on environment variables.

### Independent SQLite updates

Provider edits, incident changes, recommendation dismissals and inventory reconciliation use synchronous callbacks within immediate SQLite transactions. Provider edits write only changed provider rows. Inventory reconciliation updates device status and metadata and removes stale references. Playbook history is retained when a target is pruned. Unrelated edits no longer replace the policy, approval, lease or protocol message tables from a cached snapshot.

### Worker handover

The SQLite job queue increments the attempt number when claiming a pending job. Completion, retry and idempotency key release require the same attempt number and a processing job. A delayed worker cannot complete a replacement worker's attempt. This protects queue state. An external operation already in progress can still complete after lease loss, so uncertain playbook dispatches remain quarantined for review.

## Shared control plane and site delegation

### Available today

A global Owner can issue expiring site credentials for ReadOnly or Auditor inventory access. The inventory handler checks the site and grant in the same SQLite read transaction as the device query. It returns an explicit field list. A grant supplies no global role. Installation accounts, workers, the credential vault and the audit store are still shared. Only use this deployment within one trust domain.

The grant revocation and its pending audit event commit together in state SQLite. The audit writer uses the saved event ID across retries. After the audit transaction commits, the state writer removes that pending event. An interrupted acknowledgment can therefore be replayed. A separate record keeps revocation evidence available for retry even if the site is removed. The coordinator processes at most 32 pending records each cycle. The existing audit retention limit still applies.

### Proposed boundaries for review before delegated operations

| Boundary | Required behavior | Evidence required |
| --- | --- | --- |
| Identity | Derive the site from a verified grant on each request and stream renewal. Reject mixed site and global credentials. Owner-issued grants expire and can be revoked independently. | Two sites with identical IP ranges, concurrent sessions, revoked and expired tokens, and session-only mode. |
| Storage | Use site and stable resource ID together in relations and repository queries. Reject ambiguous site membership during migration. Pin historical evidence to its original site. | Attempt cross-site joins and changes of device ownership. Restore old snapshots into an isolated copy and reconcile the grant list before reopening. |
| Credentials | Keep distinct key material and credential references per site. Resolve references only inside authorized jobs. Restrict evidence and reports separately. | Demonstrate that a job for one site cannot read or decrypt another site's credential or retrieve its evidence. |
| Operations | Include site, grant, policy revision, device and action identity in approval and queue records. Recheck at dispatch and resume. Block state-changing work on loss of authority. | Pause between approval and execution, revoke the grant and rejoin. Confirm that work stays blocked and the decision is recorded. |
| Reporting | Build each allowed site's projection before aggregating for a global user. Remove revoked sites from cached views. | Compare counts, links, search results and stream events for each role using distinct synthetic records. |
| Connectivity | Preserve local observation order during a partition. On rejoin, deduplicate by site and event ID, refresh authority and reconcile incomplete results before another action. | Replay duplicates and out-of-order events. Record outage duration, recovery time and the maximum age of visible data by site. |

Until those checks pass, site credentials remain limited to inventory. Use the [delegation API](api.md#delegated-site-inventory) and review [operational limits](security.md#site-delegation-limits) before issuing a grant.

### Address families and overlapping networks

The optional site inventory address table references a device by both site and device ID. Each network label identifies an address space within that site. Operators can associate multiple IPv4 and IPv6 inventory addresses with one stable ID without merging other devices by address. Schema setup creates an empty table on existing installations. No automatic inference from prior addresses occurs. Overlay transport selection, active IPv6 discovery and management over annotated addresses remain outside this inventory API.

Local discovery reconciles addresses, MACs and missing devices only in the default site. Stored device updates must match the existing site. A missing site on input means the local site and cannot overwrite a remote row. The execution kernel, protocol broker and remote desktop manager reject nonlocal devices. This is a local routing safeguard. A remote execution route and site-level credential delegation still require isolation review.
