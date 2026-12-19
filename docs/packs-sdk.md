# Packs SDK

Steward packs are signed, installable operational bundles.

## What packs can contain

- subagents
- mission templates
- workload templates
- assurance templates
- finding templates
- investigation heuristics
- playbooks
- report templates
- briefing templates
- gateway templates
- adapters
- tools
- replay labs
- conformance fixtures

## Why packs matter

Packs are the main open extension surface for Steward:

- they let operators share operational knowledge without forking the product
- they make deterministic playbooks and policies portable
- they provide a validation path through replay labs and conformance fixtures
- they support signed distribution for community and managed ecosystems

## Signing and verification

Steward supports signer registration and pack verification with Ed25519 signatures.

- unsigned packs can be installed when policy allows
- verified packs retain signer identity and verification status
- compatibility checks run before install

## Authoring workflow

1. Define pack metadata and compatibility.
2. Add the resources the pack contributes.
3. Include replay labs for realistic execution traces where useful.
4. Include conformance fixtures for deterministic validation.
5. Sign the pack if you are distributing it beyond local development.

## Runtime behavior

Pack install and upgrade are materialized into Steward state.

- resources are tracked after install
- enable, disable, upgrade, and remove are API-level operations
- pack lifecycle stays DB-backed and auditable

## Public ecosystem direction

The public ecosystem should optimize for:

- reproducible operations
- signed community packs
- replayable failure scenarios
- conformance-driven compatibility

Steward intentionally prioritizes replay labs and fixtures over seeded demo content.

### Managed manifest verification

Register one Ed25519 public key in SPKI PEM form. Sign the canonical manifest and use padded base64. The API rejects extra manifest fields and accepts at most 256 resources with unique keys. A missing, disabled or replaced signer causes affected verified packs to appear disabled with failed verification in pack API reads. The stored installation record remains intact. Restoring the original signer can restore that projection.

Pack verification covers manifest metadata. Executable profiles require the separate code signature below. Restrict the adapters directory to trusted operators.

## Custom JavaScript profiles v1

The isolated profile runner supersedes the legacy in-process custom module loader. Bundled adapters use source embedded in the reviewed build. Custom code is never imported into the application. Existing unsigned or incompatible modules cannot load. Preserve their source for migration. Custom discovery, command tools, browser flows and playbook callbacks are unsupported.

1. Register an Ed25519 public key as a trusted signer. Keep the signing key offline.
2. Provide a single index.js file up to 12 KiB. Export a synchronous function such as `module.exports.match = device => device.type === "server" ? 0.7 : 0`. The only input fields are type, vendor and OS (`os`). A finite score above zero through one yields a supporting match. Zero means no match.
3. Use the profile capability alone. The manifest requires a lowercase identifier, name, version, and a runner object with sdk set to `stewardess.profile.v1`, signerId and signature. The signature is padded base64 over the UTF-8 JSON serialization of the ordered array below, without additional whitespace. Source is trimmed by the package API before storage. Sign those exact stored UTF-8 bytes. Use lowercase hexadecimal SHA-256.

```js
JSON.stringify(["stewardess.profile.v1", id, version, name, signerId, sourceSha256])
```

4. Install through the adapters API and enable explicitly. The control plane checks the signature and current trusted signer before dispatch and before accepting the score. Disabling the signer invalidates future results. A missing runner produces no match. The installed status alone cannot establish runner availability.

Use the optional Compose overlay with `docker compose -f docker-compose.yml -f compose.profiles.yml up -d` after building the local AMD64 image. For a registry install use the same reviewed digest on both services. Always keep the runner in a separate networkless container with a read-only root, no capabilities, and only the socket volume. Never attach the state directory, credentials, Docker socket or host network. The app mounts the socket directory read-only. The container is the isolation boundary. Each request uses a fresh restricted Node process. The VM timeout is 100 ms, the child deadline 800 ms and client deadline 1.5 seconds. Each application process serializes calls and allows three more to wait up to one second before socket dispatch. Excess or expired requests yield no score. Waiting and completed requests recheck signer trust and the loaded adapter. Overlap across processes can still drop requests. This version assumes a single trust domain and does not offer availability guarantees against malicious code.
