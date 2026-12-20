# Stewardess architecture at the audit baseline

This describes fork commit `ea6a4762737dc9ce57f21ff1d3e536bdfe102125` on `main`. The worktree was clean at intake and tracked `origin/main`. The only configured remote was [the Stewardess fork](https://github.com/Djclark079/stewardess.git). Product terminology in the implementation still uses Steward. See [validation](TEST_BASELINE.md) for the difference between source evidence and runtime coverage.

## Repository and runtime

| Location | Responsibility |
| --- | --- |
| [src/app](../../src/app) | Next.js App Router pages and Node route handlers in one deployable app. Routes cover state, device adoption, chat, provider configuration, policies, approvals, jobs, missions, access and more. |
| [src/components](../../src/components) and [hooks](../../src/lib/hooks) | React 19 operator shell, device panels, chat workspace, terminal/viewer and widget runtime. Tailwind 4 and Radix-based primitives support the UI. The shared state hook loads JSON snapshots and applies section updates from an SSE stream. Chat owns another stream and reconciles persistent session history. |
| [src/lib](../../src/lib) | Server-side subsystem modules, SQLite repositories, orchestration, LLM integration and execution. Some types, client helpers and hooks also live here. |
| [scripts](../../scripts), [Dockerfile](../../Dockerfile), [Compose](../../docker-compose.yml) | Native/standalone startup and tool bootstrap, plus a container build and optional remote desktop companion. |
| [tests](../../tests), [CI](../../.github/workflows/ci.yml), [public docs](..) | Vitest tests and fixtures, Node 26 Ubuntu validation and Docker build, published operator and extension guidance. |

```mermaid
flowchart LR
  UI["Operator UI"] --> API["Next.js route handlers"]
  API --> Auth["Session and RBAC guard"]
  API --> Chat["Chat and provider selection"]
  API --> State["State store and repositories"]
  Chat --> Models["AI SDK and model providers"]
  Chat --> Tools["Tool handlers"]
  Tools --> Gates["Policy, approval and execution gates"]
  Workers["In-process scheduler and workers"] --> State
  Workers --> Gates
  Scanner["Discovery and enrichment"] --> State
  Workers --> Scanner
  Gates --> Brokers["Protocol clients and process runners"]
  Brokers --> Vault["Encrypted credential vault"]
  Brokers --> Targets["Managed devices"]
  State --> SQLite["State and audit SQLite databases"]
  State --> UI
```

## State, migrations and lifecycle

- [Database initialization](../../src/lib/state/db.ts#L2298) lazily opens `.steward/steward_state.db` and `.steward/steward_audit.db` under a path derived from the working directory. It enables WAL and runs schema creation, additive migrations, rebuilds and data-repair passes. Some migrations use metadata markers. State and audit/queue changes span two database files. Corruption recovery archives the affected files and can open a new database in place, including a separate path for audit corruption. [Database paths](../../src/lib/state/db.ts#L43), [recovery](../../src/lib/state/db.ts#L2477).
- [State store](../../src/lib/state/store.ts), [graph](../../src/lib/state/graph.ts) and [metrics](../../src/lib/metrics/service.ts) maintain relational records and graph projections with temporal history. Inventory, incidents, policies, auth, provider configuration, workloads and assurances, playbooks, mission planning and notification metadata share the state DB. Audit, credential-access events and durable jobs share the audit DB. The vault and evidence artifacts live alongside SQLite in separate files.
- Runtime, system and auth settings are DB-backed. The state model includes settings history, although a complete as-of contract across settings domains and uniformly atomic writes across vault, state and audit require additional work. The state endpoint returns a broad snapshot and bounded action history. The [state stream](../../src/app/api/state/stream/route.ts) polls revisions per connection and emits changed sections and control-plane health.
- [Instrumentation](../../src/instrumentation.ts) currently returns without starting the control plane. The reachable startup paths found are the [manual runner](../../src/app/api/agent/run/route.ts) and [playbook queue wake](../../src/lib/playbooks/orchestrator.ts#L14). The standalone Docker command starts the Next server. The [health route](../../src/app/api/health/route.ts) reads state and attempts vault unlock independently of worker startup. A healthy HTTP response therefore gives no assurance that background monitoring started after a cold restart.

## Control plane and operational model

[Agent loop](../../src/lib/agent/loop.ts#L2457) runs process-local timers, coordinated by SQLite leases. It schedules scanner, discovery enrichment, remediation and mission-autonomy lanes, with separate digest, widget automation, session cleanup, approval expiry, gateway and notification work. Durable jobs use idempotency keys, claim/requeue logic and persisted run status. [State store job implementation](../../src/lib/state/store.ts#L3480). A remote side effect can outlive a process or timeout, so the lease and row status alone cannot establish exactly-once execution. In-memory chat streams, desktop bridges and browser resources have different restart semantics from persisted records. [Execution lanes](../../src/lib/execution/lanes.ts), [chat stream registry](../../src/lib/assistant/chat-stream-registry.ts).

[Monitoring contracts](../../src/lib/monitoring/contracts.ts) attach assurances to workloads. Checks and discovery feed incidents, findings, recommendations, baselines and observations. [Finding routing](../../src/lib/findings/router.ts) and [autonomy runtime](../../src/lib/autonomy/runtime.ts) coordinate persisted investigations, mission runs and schedules, delegation, standing orders, and linked operational evidence. Subagents are persisted domain ownership and delegation records processed by the same runtime. Their names imply no separate security sandbox or separate operating-system worker. The [Telegram gateway](../../src/lib/gateway/service.ts) links inbound activity to conversations and missions. [Notifications](../../src/lib/notifications/manager.ts) and [digest](../../src/lib/digest/scheduler.ts) have their own persistence and scheduling paths.

## Discovery, classification and onboarding

[Discovery engine](../../src/lib/discovery/engine.ts#L1018) merges local neighbor data, optional packet capture, active mDNS and SSDP, TCP/ping or Nmap evidence, and adapter discovery. Deferred enrichment adds hostname resolution, service fingerprints, deeper Nmap observations and optional browser observation. Evidence is normalized and used for [classification](../../src/lib/discovery/classify.ts), [device identity](../../src/lib/devices/identity.ts) and [protocol negotiation](../../src/lib/protocols/negotiator.ts). [Target generation](../../src/lib/discovery/active.ts#L247) infers RFC1918 IPv4 ranges from local interfaces and evidence. Current discovery should be treated as namespace- and link-dependent. See [Issue F](ENGINEERING_AUDIT.md#f--discovery-in-containers-and-routed-networks).

The dedicated [onboarding page](../../src/app/devices/[id]/onboarding/page.tsx) and [onboarding orchestrator](../../src/lib/adoption/orchestrator.ts) organize access questions, credential validation, device profiles, workloads, assurances and reviewable proposals. Credential UI routes use structured inputs and redacted responses, persisting references in SQLite and secrets in the vault. [Credential service](../../src/lib/adoption/credentials.ts). Chat has separate credential-related operations with a different trust boundary.

## Conversation, policy and execution

[Chat route](../../src/app/api/chat/route.ts) combines device context, messages, routing, artifacts, onboarding and typed tools. It uses the Vercel AI SDK for streaming, generation and structured outputs, plus tool-call repair in [LLM helpers](../../src/lib/llm). [Provider adapters](../../src/lib/llm/providers.ts) support SDK-specific implementations, OAuth paths and OpenAI-compatible Chat Completions. Native OpenAI API-key generation uses Responses. [Provider metadata](../../src/lib/llm/registry.ts), [model discovery and capability rules](../../src/lib/llm/models.ts). Model configuration and capability support are different concerns. A successful model listing does not validate tool calling, structured output or streaming.

[Policy evaluation](../../src/lib/policy/engine.ts) combines scope, tier, action class, risk, maintenance windows, criticality and failure history. [Approval queue](../../src/lib/approvals/queue.ts) records decisions and TTL. [Playbook runtime](../../src/lib/playbooks/runtime.ts) executes typed steps through gates with preflight, verification, waiting/resume, and rollback where defined. [Execution kernel](../../src/lib/adapters/execution-kernel.ts) and [protocol broker](../../src/lib/adapters/protocol-broker.ts) resolve operation definitions and dispatch permitted work. Dedicated paths also exist for local tools, widgets, terminal, desktop, browser and MQTT sessions. A complete invariant across these entry points needs an explicit review and tests.

Execution spans SSH and shell-backed utilities, WinRM/PowerShell, HTTP APIs, SNMP tooling, MQTT, Docker-oriented SSH operations, Playwright, RDP and VNC via Guacamole/noVNC. Each path has distinct dependencies and credentials. The code includes concrete backup, certificate, disk, service and configuration playbook definitions. Their existence gives no device-compatibility or rollback guarantee.

## Extensions, identity and distribution

- [Adapter registry](../../src/lib/adapters/registry.ts) handles bundled manifests, skills and bindings. [Loader](../../src/lib/adapters/loader.ts#L203) can import local adapter code into the same process. [Starter pack](../../src/lib/adapters/starter-pack.ts) has concrete Linux, Windows, Docker, network and device-specific entries. [Pack service](../../src/lib/packs/service.ts) installs operational manifests with a verified-signature path. Pack provenance and arbitrary adapter code execution have different trust models.
- [Auth](../../src/lib/auth) uses local password hashes, DB-backed sessions, service tokens, OIDC and LDAP flows. [RBAC](../../src/lib/auth/rbac.ts) maps methods and paths to broad permissions. Auth enforcement is called by handlers and includes open and legacy compatibility behavior. Viewer paths have additional token and lease checks.
- The review branch builds a Node 26 standalone image on Ubuntu 26.04 for Linux AMD64, runs as UID 1001, and packages native tools, Chromium and PowerShell. Compose builds locally, persists `/app/.steward`, publishes application/viewer ports and runs guacd on its service network. Native startup stages the standalone server in a generated directory and resolves back to the repository state path. External dependencies include provider APIs, optionally OIDC/LDAP, Telegram, notification and web-search services, plus device protocols. See [distribution evaluation](ENGINEERING_AUDIT.md#distribution).

The audit found working implementation paths for inventory, onboarding, graph history, jobs, local auth, playbooks and the autonomy records described here. The source and workflow inventory provided no basis to claim supported multi-site federation, MSP isolation, hardware-backed vault recovery, an immutable audit ledger, an IPv6 discovery sweep, or device-level coverage across all advertised adapter families. Those claims need implementation and validation before release.
