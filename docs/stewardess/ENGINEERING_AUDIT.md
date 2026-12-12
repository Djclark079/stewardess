# Stewardess engineering audit

Baseline `ea6a476`. The existing App Router, SQLite state, typed playbooks and execution adapters are a viable foundation. The highest-cost work is at subsystem boundaries, especially startup, vault persistence, permissions and egress. Most operator-facing defects can be corrected at their current entry points.

## A — Docker build heap exhaustion

**Observed upstream.** The image builds with Node 22, `npm run build` and no explicit heap budget. Webpack is selected by the package script and the build worker is disabled in Next configuration. A Node 22.24.0 production build completed with default heap on macOS ARM64 at about 2.42 GiB peak RSS. That observation covers one host, source revision and build invocation. A constrained Linux VM or BuildKit cgroup has a different memory budget, including worker processes and native allocations. [Dockerfile](../../Dockerfile#L14), [Next config](../../next.config.ts), [results](TEST_BASELINE.md#production-build).

Profile cold and warm builds on Linux AMD64 and ARM64 and record VM, cgroup, swap and peak use by phase. A 4 GiB V8 old-space override is a useful comparison point with sufficient VM headroom. Allow a documented build-only Docker argument if measurements justify it. Move the operator workflow to prebuilt images. Vendor licensed font assets or otherwise make production builds independent of Google Fonts availability.

## B — Custom provider authentication

**Confirmed.** Custom, Ollama and LM Studio are described as not requiring a key. The settings UI interprets that as hiding key entry. The config write path supports a vault-backed key and the compatible client accepts a resolved token. Provider status also uses the same required-key flag, so the metadata change must cover credential presence and readiness. Model execution currently supplies a placeholder key when no real token is present. [Registry](../../src/lib/llm/registry.ts#L171), [settings](../../src/app/settings/page.tsx#L869), [status](../../src/app/api/providers/status/route.ts), [compatible client](../../src/lib/llm/providers.ts#L246).

Expose required, optional and unsupported auth as distinct states. Preserve the configured key on an empty edit, use an explicit clear action, handle key replacement atomically, and omit authentication headers for genuinely anonymous configurations where client support permits it.

## C — Circular model discovery

**Confirmed with a partial exception.** Model discovery sends only provider ID and refresh flag. The GET route resolves stored or default settings. Save requires a selected model from that list, except when a draft API key is present and no model is selected. The POST route already validates with draft URL/key overrides and can choose the first model for a new enabled provider. DB config is updated before the vault write, so failure can partially apply a save. The current UI therefore blocks a new custom endpoint even though the backend already has most of the probe plumbing. [Settings fetch and save](../../src/app/settings/page.tsx#L735), [models route](../../src/app/api/providers/models/route.ts#L9), [save route](../../src/app/api/providers/route.ts#L74).

Add an authenticated draft probe that accepts credentials in the request body, returns sanitized connectivity, authentication and model results, and performs no settings mutations. Scope cached results to the draft or avoid shared caching. Discard responses when the draft changes. Save revalidates the chosen model and preserves the active configuration on failure. Keep typed model entry as an explicit option for documented providers whose listing endpoint is absent, with a separately verified invocation.

## D — Provider/model request compatibility

**Confirmed request mismatch in source.** Chat sets temperature to 0.2 on multiple generation paths. There is already SDK middleware for temperature suppression. Its support check relies on provider identity and limited model-name patterns for native OpenAI and DeepSeek. Generic compatible endpoints default to sending temperature. The reported LiteLLM rejection was not replayed. Native OpenAI uses Responses for API keys, while the generic OpenAI-compatible builder explicitly uses Chat Completions. [Chat](../../src/app/api/chat/route.ts#L1914), [capability rules](../../src/lib/llm/models.ts#L465), [middleware](../../src/lib/llm/providers.ts#L213). The LiteLLM settings workaround belongs to the gateway deployment.

Use a capability profile per connection/model and API family, with conservative defaults and operator overrides persisted through settings. Route temperature, reasoning effort, output limits, tool calls, structured output and streaming through it for both synchronous and streaming requests. Keep provider-reported capabilities distinct from manually verified ones. An auth/list-model check gives no evidence about inference features. Test wire shapes with fake providers, including unknown models and reasoning-enabled models.

## E — HTTP chat submission

**Confirmed.** The hook creates optimistic IDs using `crypto.randomUUID()` before the stream's try/catch. An existing chat can fail before the chat POST, and new-chat submission can make a session-creation call before the failure. The browser restricts randomUUID to secure contexts. Draft preservation and error display must cover every caller of the shared hook. [Chat hook](../../src/lib/hooks/use-chat-runtime.tsx#L582), [browser API](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID).

Keep drafts until acceptance or restore them on failure. Generate transient optimistic IDs within the guarded path, using browser crypto or server-issued IDs, and reserve secure contexts for auth and other sensitive features. Display an actionable HTTPS warning on insecure origins. Test both an existing and new chat and an interrupted stream over synthetic HTTP and HTTPS browser origins.

## F — Discovery in containers and routed networks

**Likely explanation for the reported bridge result.** Interface discovery inspects the container namespace and accepts RFC1918 IPv4 interfaces. The helper sorts a name-based virtual flag, but `eth0` inside a bridge namespace need not be marked virtual. Active subnet candidates are deduplicated and sorted separately, so interface ranking is no authorization mechanism. Local and observation-derived seeds drive active target generation. There is no complete operator CIDR/interface policy in the inspected configuration. [Interfaces](../../src/lib/discovery/local.ts#L201), [subnet logic](../../src/lib/discovery/active.ts#L247), [pipeline](../../src/lib/discovery/engine.ts#L1018).

| Deployment or protocol | Current boundary and proposed verification |
| --- | --- |
| Linux bridge | Routed unicast can reach explicitly configured networks where routing and firewall permit it. Host neighbor tables, link-local multicast and physical packet capture normally remain outside the container's view. Probe target selection independently from reachability. |
| Linux host networking | The process can see host interfaces, and ports bind directly on the host. Validate isolation, enrollment, explicit interfaces and the guacd endpoint because Compose service-name resolution may no longer work for the app. Host networking success remains unverified. |
| VLANs and routing | ARP, mDNS and SSDP are link-dependent unless relayed or collected per segment. Authenticated unicast SNMP and TCP can work across permitted routes. Test two isolated synthetic VLANs and empty-scope defaults before shipping. |
| IPv6 and Tailscale | Active inference is IPv4/RFC1918. Tailscale's typical CGNAT IPv4 and IPv6 addresses fall outside that path, and a routed overlay should be treated separately from LAN multicast. Add explicit address-family and route coverage after scoped IPv4 works. |
| Privilege | Test unicast TCP with a non-root process and without added caps, then optional raw probes and tshark permissions separately. Test rootless Docker, Linux host networking and Docker Desktop as distinct profiles. [Packet collector](../../src/lib/discovery/packet-intel.ts), [container caps](../../docker-compose.yml#L19). |

The first change is a server-side scope contract for all phases, including adapter-derived and redirected targets. Persist include/exclude CIDRs, interface selections, enablement, cadence and budgets. Preview the resulting target plan before any collection. Include explicit flags for disabled or unsupported phases and validate cancellation. Do not treat a subnet name or private address as consent.

## G — Vault lifecycle and recovery

For Linux upgrades, preserve encrypted volumes before migration. Follow the [operator guide](../operator-guide.md) for key provisioning and recovery.

## H — Diagnostic visibility

**Confirmed gaps.** Several services log to console independently. Chat has error mapping and background state exposes progress, but there is no consistent correlation ID joining browser, API, provider, worker and broker events. Public health is a combined snapshot and vault operation with a successful HTTP status even when the vault is unavailable. [Chat errors](../../src/lib/chat/errors.ts), [discovery diagnostics](../../src/lib/discovery/diagnostics.ts), [worker](../../src/lib/agent/loop.ts#L2700), [health](../../src/app/api/health/route.ts#L7).

Introduce typed error codes and redacted structured events. Show request/run IDs, lane heartbeat, last successful scan, phase duration and skipped/error reasons. Separate passive liveness from readiness for database, migrations, vault, worker and optional integrations. Use DB-backed log settings and a small allowlisted metrics surface without credentials, IPs, hostnames, prompts or raw responses as metric labels.

## Reliability and maintainability

| Area | Evidence and scope of change |
| --- | --- |
| Cold boot and restart | [Instrumentation](../../src/instrumentation.ts) is a no-op and worker startup is reachable through activity paths. **Targeted lifecycle entry point** plus lease/heartbeat and graceful shutdown contract. Test unattended startup without running discovery on an unscoped deployment. |
| Durable execution | Job claims use transactions, dedupe keys and stale requeue. Approval and queue status, remote side effects and audit can straddle multiple commits. **Architectural boundary** for transactional intent, external idempotency where available, and reconciliation/readback for ambiguous effects. [Store jobs](../../src/lib/state/store.ts#L3480), [playbook scheduling](../../src/lib/playbooks/orchestrator.ts#L33). |
| Persistence and migration | Additive repair and markers cover historical data. Repeated sync SQL and automatic fresh DB fallback complicate failure recovery. **Architectural boundary** for explicit migration sequencing, readiness on corruption and coordinated verified backups. Adopt incrementally using existing SQLite. [Schema and migrations](../../src/lib/state/db.ts#L2298), [recovery](../../src/lib/state/db.ts#L2477). |
| Type and API contracts | TypeScript is strict, and shared Zod schemas and structured operation types are strengths. Some handlers cast, broadly pass JSON, flatten authorization errors or surface raw upstream errors. **Targeted** shared schemas, response/error contracts and tests at route boundaries. [TS config](../../tsconfig.json), [provider models example](../../src/app/api/providers/models/route.ts), [execution schema](../../src/lib/adapters/execution-kernel.ts). |
| Component size and duplication | State store has about 6,300 lines, agent loop 3,100, settings page 2,600 and chat route 2,300. Credentials, policy and lifecycle are invoked through several services. Extract provider setup and execution services as work touches them. Keep established route and schema compatibility. Split by dependency direction and coverage needs. |
| Real-time resources | State SSE starts a one-second polling interval per connection and uses request abort for cleanup. Background timers, browser/desktop processes and stream registries also have process-local state. **Targeted** explicit cleanup, backpressure, bounded concurrency and disconnect tests. [SSE](../../src/app/api/state/stream/route.ts), [desktop manager](../../src/lib/remote-desktop/manager.ts), [browser manager](../../src/lib/web-sessions/manager.ts). |
| Capability maturity | Admission, typed plans, operational packs and concrete WinRM, SSH, MQTT, HTTP and SNMP-related paths exist. Passing fixture replay does not establish integration reliability. Publish a support matrix by protocol, device, transport and verified workflow. Gate experimental widget/interactive functionality behind explicit settings and permissions. |

## Distribution

The repository builds locally in Compose and validates a Docker build in CI. The inspected workflows publish no versioned images or multi-architecture artifacts. The image includes Chromium, PowerShell, nmap, tshark and SNMP tooling, plus a separate guacd service in Compose. Dependency availability on AMD64 and ARM64 must be proven by actual image builds and smoke tests. [CI](../../.github/workflows/ci.yml), [Dockerfile](../../Dockerfile), [Compose](../../docker-compose.yml).

Publish versioned, signed GHCR image manifests for Linux AMD64 and ARM64. Pin image and companion versions or digests in the stable Compose example. Keep a single replica initially. Make desktop/capture services optional profiles and default to local/proxy access with minimal capabilities. Document UID 1001 volume ownership, persistent state, independently stored wrapping material, migration prerequisites and rollback from a verified pre-upgrade snapshot when schema versions are incompatible. Require health probes that distinguish transport, startup, and readiness.

Use a loopback backend for Tailscale Serve with tailnet access rules and HTTPS, and test regular reverse proxies with cookie flags, correct external OAuth URLs, unbuffered SSE and authenticated WebSocket upgrades. Test the viewer endpoint explicitly since it has an additional port/path. Verify Arcane can deploy the pinned Compose example, including persistent volumes, health, optional profiles and mount-based key provisioning. Arcane and proxy smoke tests remain future release tests. [Tailscale Serve documentation](https://tailscale.com/docs/reference/tailscale-cli/serve).

## Identity and upstream

Plan a later change for app title and shell, icons/logo, public README and screenshots, package metadata, image namespace, releases, project URLs and installation docs. Coordinate package and lockfile changes. Keep `.steward`, SQLite filenames and schema keys, vault/OAuth/Keychain identifiers, adapter and pack IDs, migration markers, current API routes, cookie/header contracts and persisted actor/type strings compatible unless a versioned migration deliberately changes them. Renaming the Compose project or volume needs an explicit existing-volume mapping.

Keep MIT notices and upstream attribution and use a read-only upstream remote for controlled comparisons. Track a known upstream SHA in release notes. Review and incorporate focused upstream changes with a documented reason, preserve commit attribution, and run migration and permission regression suites before merging. [License](../../LICENSE), [upstream Steward](https://github.com/braedonsaunders/steward), [workflow guidance](PROJECT_GUIDELINES.md).
