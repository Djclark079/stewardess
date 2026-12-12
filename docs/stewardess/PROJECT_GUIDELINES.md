# Stewardess project guidelines

These are proposed engineering practices following the initial audit. [Repository instructions](../../AGENTS.md) govern implementation. Maintain the [upstream MIT notice](../../LICENSE), contributor attribution and provenance.

## Architecture and configuration

- Keep product tunables in SQLite and expose them through managed settings/UI/API. Avoid runtime environment variables and `.env` files for product behavior. Treat externally mounted wrapping key material as a bootstrap secret. Persist its non-secret identity, lifecycle and settings in managed state. Build-only resource overrides belong to the build and release system.
- Preserve the current Next.js and SQLite architecture as improvements land. Add boundaries where they improve correctness and testability, including credential handling, policy dispatch, worker lifecycle and persisted state. Prefer typed operations and shared schemas at leaf dispatch. Reuse existing data and route contracts.
- Design persisted operations for retry, cancellation, duplicate delivery and interruption. Keep intent durable and reconcile external effects before repeating them. Add observable failure states and actionable recovery steps. Make destructive migrations explicit and resumable.
- Update the public [architecture](../architecture.md), [operator](../operator-guide.md), [security](../security.md), [API](../api.md) and [pack SDK](../packs-sdk.md) documentation when a behavior changes. Keep this directory as audit and roadmap material.

## Trust and execution

- Treat device names, telemetry, browser content, logs, pack descriptions and model output as untrusted input. Parse and bound data, retain provenance, and apply redaction before crossing process, storage, browser or model boundaries. Keep operator secrets out of chat.
- Make authentication, destination scope and approval enforceable in code independent of prompts. Derive risk from typed operation semantics. Require a distinct grant for interactive shells or desktops. Minimize device permissions, browser and container capabilities, and scope of companion ports.
- Use synthetic secrets for tests. Keep secrets behind handles in UI and agent tools and redact failures before displaying or logging them. Review request targets, redirect handling, process arguments, artifacts and backups as independent exposure paths.
- Require authorization for every discovery scope. Keep passive observation, active discovery, authenticated execution and management changes individually visible to the operator.

## Development and validation

1. Use an isolated checkout with fixture data. Review the project's lifecycle scripts before dependency installation. Production credentials and network access are excluded from routine development tests.
2. Keep changes focused and include a regression test when behavior, persistence or security boundaries change. For policy or auth, test denied paths with a mock execution sink and assert no side effect.
3. Use the supported Node major and lockfile. Run the lint, test and production build gates from [the baseline](TEST_BASELINE.md). Use ephemeral local services or protocol fixtures for end-to-end tests and isolate discovery networks.
4. Review migration compatibility and runtime behavior with the prior released state format. A rollback procedure must include the original app image and a compatible or restored state snapshot. Verify each release with a representative synthetic restart and backup restoration.
5. Record exact versions, scopes, measured resource use and unverified assumptions in PRs. Keep security findings and detailed remediation drafts in the appropriate private channel until reviewed.

## Release and upstream

- Version images and releases together. Publish GHCR artifacts after Linux AMD64 and ARM64 smoke tests, SBOM, image scan, provenance and a signature. Use least-privilege workflow permissions, pin third-party actions to reviewed commit SHAs, and scope package write access to release jobs. The existing [CodeFlow workflow](../../.github/workflows/codeflow-card.yml) uses a version-tagged third-party action with repository write permissions. Review it independently of release.
- Publish stable Compose examples that pull pinned images. Include proxy/Tailscale and Arcane validation, backup/restore, health checks, resource guidance and a compatibility matrix. Keep UI changes traceable separately from internal state identifiers in release notes.
- Keep the fork's `origin` and configure upstream for read-only fetches when development begins. Record the upstream commit used for each release. Review upstream changes by subsystem and select focused commits or merge deliberate batches in a branch with migration tests. Keep commit authorship and MIT attribution. Contribute general fixes upstream after review, without including fork-only deployment details or sensitive findings in public PRs. [Upstream Steward](https://github.com/braedonsaunders/steward).
