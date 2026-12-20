<div align="center">
  <h1>Stewardess</h1>
  <p><strong>Your network's first employee.</strong></p>
  <p>
    <a href="#quickstart"><strong>Quickstart</strong></a>
    |
    <a href="#screenshots"><strong>Screenshots</strong></a>
    |
    <a href="#documentation"><strong>Documentation</strong></a>
    |
    <a href="#core-capabilities"><strong>Core Capabilities</strong></a>
    |
    <a href="./docs/api.md"><strong>API Guide</strong></a>
  </p>
  <p>
    <img alt="Self-hosted" src="https://img.shields.io/badge/self--hosted-yes-0f766e?style=for-the-badge" />
    <img alt="SQLite-backed state" src="https://img.shields.io/badge/state-SQLite-1d4ed8?style=for-the-badge" />
    <img alt="RBAC" src="https://img.shields.io/badge/access-RBAC%20%2B%20SSO-7c3aed?style=for-the-badge" />
    <img alt="Remote access" src="https://img.shields.io/badge/remote-RDP%20%2F%20VNC%20%2F%20terminal-0f172a?style=for-the-badge" />
  </p>
</div>

Stewardess is a self-hosted IT assistant for small networks. It keeps a local inventory of devices and dependencies, investigates incidents, and helps operators decide what to fix. Ask questions in chat, inspect the evidence, and review proposed changes before they run.

> **Ubuntu 26.04 and Node.js 26 LTS preview for Linux AMD64.** The [signed image built from `52372a3`](https://github.com/Djclark079/stewardess/actions/runs/50580752800) is for isolated evaluation. Compatibility tests use simulators. Physical device certification, production package review, sensitive evidence handling review, and recovery testing with representative data remain open. See [implementation status and test results](./docs/stewardess/IMPLEMENTATION_STATUS.md). The [SSH enrollment and VM replacement controls](./docs/operator-guide.md#ssh-enrollment-and-vm-replacement) are included in this preview.

## Quickstart

### Run the signed image

Use a checkout of this repository on an x86_64 Ubuntu host with Docker Engine, Docker Compose v2, OpenSSL, Python 3, and Cosign. Run the commands from the repository root. [compose.review.yml](./compose.review.yml) pins the image by digest and binds the web app to host loopback. It runs one app container without a desktop gateway, custom profile runner, or scheduled backup mount.

**Upgrading an existing installation?** First follow [existing vaults and recovery](./docs/operator-guide.md#existing-vaults-and-recovery). Preserve the Compose project name, `steward_state` volume, and original key. Run only one app instance per volume. Older vaults may require the original container identity to unlock.

**1. Provision the wrapping key once on a fresh host.** These commands assume rootful Docker without UID remapping. They refuse to overwrite an existing key. Keep a protected copy of the key separate from the state volume before storing credentials.

```sh
sudo install -d -m 0700 /etc/steward &&
sudo sh -ec 'umask 077; set -C; openssl rand -hex 32 > /etc/steward/vault-key' &&
sudo chown 1001:1001 /etc/steward/vault-key &&
sudo chmod 0400 /etc/steward/vault-key
```

**2. Verify and start the pinned image.** The [verification script](./scripts/verify-review.sh) checks the signature, SPDX attestation, signed build record, architecture, and source revision. If verification fails, stop and review the [image verification guide](./docs/operator-guide.md#public-amd64-review-images).

```sh
ref=$(docker compose -f compose.review.yml config --images) &&
revision=$(sed -n 's/^x-review-revision: "\([a-f0-9]*\)"$/\1/p' compose.review.yml) &&
sh scripts/verify-review.sh "$ref" "$revision" preview &&
docker compose -f compose.review.yml up -d --no-build --wait
```

**3. Create the first Owner.** Open [the access page](http://127.0.0.1:3010/access) on the Docker host. For remote access, use an authenticated HTTPS reverse proxy or Tailscale Serve. Once the page loads, read the one-time code in a private terminal and enter it with your new username and password.

```sh
docker compose -f compose.review.yml exec steward cat /app/.steward/setup-code
```

**4. Choose what to enable.** Discovery, automatic worker startup, packet capture, and scheduled backups start disabled. Set an authorized discovery scope and review approval policies before enabling work. The image includes TShark 4.6.11 and an [optional isolated capture worker](./docs/operator-guide.md#packet-capture-opt-in). The quickstart leaves the worker out.

## Core capabilities

- **Inventory and topology.** Track device health, services, credentials, and dependencies. Global Owners can add [IPv6 and overlay annotations](./docs/api.md#dual-stack-inventory-annotations) for inventory only.
- **Incident response.** Use the inbox, investigations, missions, and briefings to track problems over time. Review playbook decisions and check [interrupted work](./docs/operator-guide.md#worker-startup-and-interrupted-playbooks) before retrying.
- **Chat and widgets.** Ask about live state using a hosted provider or a [local OpenAI-compatible endpoint](./docs/operator-guide.md#openai-compatible-provider-profiles). Chat preserves tool evidence across automatic continuations, rejects target substitutions during argument repair, and requires a confirmed write to report a widget save. Failure messages retain specific details after redaction.
- **Notifications.** The review branch adds [Discord bot delivery](./docs/operator-guide.md#discord-bot-delivery) alongside Telegram and a [direct HTTPS webhook](./docs/operator-guide.md#notification-destinations). Telegram approval commands direct you to sign in. Make decisions in **Jobs → Pending**.
- **Site access.** Delegated ReadOnly and Auditor roles can view site inventory and summaries on a [shared control plane](./docs/api.md#delegated-site-inventory). Sites share one trust domain.
- **Extensions.** Install signed packs. Custom JavaScript is limited to signed scoring profiles in a separate network-isolated runner. See the [Packs SDK](./docs/packs-sdk.md) for supported extensions.

### Model providers

Choose a provider in Settings. Options include OpenAI, Anthropic, Google, Mistral, Groq, xAI, Cohere, DeepSeek, Perplexity, Fireworks, Together AI, OpenRouter, Ollama, LM Studio, and custom OpenAI-compatible endpoints. Provider settings live in SQLite and API keys go in the encrypted vault. Review what context you send before connecting a hosted model.

## State and recovery

Runtime settings live in SQLite and are managed through the app and API. Keep product configuration out of environment variables and `.env` files. Operator access requires authentication. Local accounts, OIDC, LDAP, and scoped service access are covered in the [security guide](./docs/security.md).

The `steward_state` volume mounts at `/app/.steward` and contains the state and audit databases, encrypted vault, wrapped data key, and artifacts. Compose mounts the external wrapping key read-only at `/run/secrets/steward_vault_key`.

[Scheduled encrypted backups](./docs/operator-guide.md#scheduled-backup-operation-on-linux-amd64) require dedicated storage and a separate operator-held recovery key. Practice an [offline restore](./docs/operator-guide.md#offline-backup-and-restore) with disposable data before relying on backups.

## Screenshots
<table>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/inbox-overview.png" alt="Stewardess dashboard and inbox overview" />
      <p><strong>Inbox and morning briefing</strong><br />Critical issues, approvals, recommendations, and operator context in one surface.</p>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/chat-workspace.png" alt="Stewardess chat workspace" />
      <p><strong>Conversation as the interface</strong><br />Ask why the NAS was slow yesterday and get an answer backed by live state.</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/device-detail.png" alt="Stewardess device detail and management surface" />
      <p><strong>Device detail and management surface</strong><br />Per-device health, credentials, capabilities, autonomy tier, and recent actions.</p>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/topology-map.png" alt="Stewardess topology and dependency map" />
      <p><strong>Topology and dependencies</strong><br />Understand blast radius, upstream dependencies, and the shape of the network at a glance.</p>
    </td>
  </tr>
</table>

## Documentation

- [Architecture](./docs/architecture.md)
- [Operator Guide](./docs/operator-guide.md)
- [Security](./docs/security.md)
- [API Guide](./docs/api.md)
- [Packs SDK](./docs/packs-sdk.md)

- [Development roadmap](./docs/stewardess/DEVELOPMENT_ROADMAP.md)

## Development

For a Linux AMD64 source build with the desktop gateway, follow the [Ubuntu Compose instructions](./docs/operator-guide.md#docker-on-ubuntu-x86_64). The source stack and review stack both use port 3010 by default.

For native development, use Node.js 26 LTS. On Linux, provision the wrapping key at `/run/secrets/steward_vault_key` for the service user. Install hooks may install network tools, Playwright, and remote desktop dependencies. The development startup script frees ports 3010 and 3011, so check for other services first.

```sh
npm install
npm run dev
```

Open [the local access page](http://localhost:3010/access) and read the initial code privately from `.steward/setup-code`.

## Validation

```sh
npm run lint
npx --no-install tsc --noEmit
npm test
npm run build
```

The [CI workflow](./.github/workflows/ci.yml) also checks the Linux AMD64 container. See the [release instructions](./docs/operator-guide.md#public-amd64-review-images) for image publication and verification.

## Contributing

If you are contributing:

- Keep runtime and product configuration DB-backed
- Prefer deterministic execution paths and auditable state transitions
- Update public docs when product behavior changes

### Main branch statistics

<p align="center">
  <a href="https://github.com/braedonsaunders/codeflow"><img src="https://raw.githubusercontent.com/Djclark079/stewardess/codeflow-card/card.svg" alt="Main branch codebase stats — powered by codeflow" width="100%" /></a>
</p>

## License

Stewardess is a fork of [Steward](https://github.com/braedonsaunders/steward) by the Steward Contributors. The original copyright and [MIT License](./LICENSE) apply.
