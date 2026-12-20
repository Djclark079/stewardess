import { bindTransport, managedTransport } from "@/lib/credentials/transport";
import { matchesSshScope, observeSshKey, sshScope, usesSsh } from "@/lib/security/ssh";
import { desktopScope } from "@/lib/remote-desktop/credential-scope";
import { isIPv4 } from "node:net";
import { randomUUID } from "node:crypto";
import {
  type HttpApiCredentialAuthMode,
  requiresHttpApiAccountLabel,
  getHttpApiCredentialAuth,
  withHttpApiCredentialAuth,
} from "@/lib/credentials/http-api";
import { isSupportedCredentialProtocol, normalizeCredentialProtocol } from "@/lib/protocols/catalog";
import { stateStore } from "@/lib/state/store";
import { vault } from "@/lib/security/vault";
import type { DeviceCredential } from "@/lib/state/types";

export interface StoreDeviceCredentialInput {
  deviceId: string;
  protocol: string;
  secret: string;
  adapterId?: string;
  accountLabel?: string;
  scopeJson?: Record<string, unknown>;
}

export interface UpdateDeviceCredentialInput {
  deviceId: string;
  credentialId: string;
  protocol?: string;
  secret?: string;
  accountLabel?: string;
  scopeJson?: Record<string, unknown>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultScope(protocol: string): Record<string, unknown> {
  switch (protocol) {
    case "ssh":
      return { level: "admin", operations: ["shell", "service-control"] };
    case "telnet":
      return { level: "admin", operations: ["shell", "legacy-console"] };
    case "winrm":
      return { level: "admin", operations: ["service-control", "eventlog"] };
    case "powershell-ssh":
      return { level: "admin", operations: ["powershell", "shell", "service-control"] };
    case "wmi":
      return { level: "admin", operations: ["inventory", "process-control", "service-control"] };
    case "smb":
      return { level: "admin", operations: ["file-copy", "share-access", "artifact-collection"] };
    case "rdp":
      return { level: "operator", operations: ["interactive-remote-control", "session-launch"] };
    case "vnc":
      return { level: "operator", operations: ["interactive-remote-control", "session-launch"] };
    case "snmp":
      return { level: "read", operations: ["telemetry"] };
    case "docker":
      return { level: "admin", operations: ["container-control"] };
    case "kubernetes":
      return { level: "admin", operations: ["workload-control"] };
    case "http-api":
      return withHttpApiCredentialAuth({ level: "admin", operations: ["api", "config"] });
    case "mqtt":
      return { level: "operator", operations: ["telemetry", "message-publish", "message-subscribe"] };
    default:
      return { level: "read", operations: ["observe"] };
  }
}

function mergeCredentialScope(
  protocol: string,
  baseScope?: Record<string, unknown>,
  overrideScope?: Record<string, unknown>,
): Record<string, unknown> {
  const merged = {
    ...defaultScope(protocol),
    ...(baseScope ?? {}),
    ...(overrideScope ?? {}),
  };
  if (protocol !== "http-api") {
    return merged;
  }

  const authOverride = isRecord(overrideScope?.auth) ? overrideScope.auth : undefined;
  return withHttpApiCredentialAuth(merged, {
    ...(authOverride && typeof authOverride.mode === "string"
      ? { mode: authOverride.mode as HttpApiCredentialAuthMode }
      : {}),
    ...(authOverride && typeof authOverride.headerName === "string" ? { headerName: authOverride.headerName } : {}),
    ...(authOverride && typeof authOverride.queryParamName === "string" ? { queryParamName: authOverride.queryParamName } : {}),
    ...(authOverride && typeof authOverride.pathPrefix === "string" ? { pathPrefix: authOverride.pathPrefix } : {}),
  });
}

function normalizeAccountLabel(value?: string): string {
  return value?.trim().toLowerCase() ?? "";
}

function bindHttpOrigin(device: { ip: string; siteId?: string }, scope: Record<string, unknown>) {
  const port = scope.httpsPort ?? 443;
  if (!isIPv4(device.ip) || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error("HTTP credentials require a device IPv4 address and valid HTTPS port");
  }
  scope.origin = new URL("https://" + device.ip + ":" + port).origin;
  scope.siteId = device.siteId ?? "site.local.default";
}

function scopeIdentityKey(protocol: string, scope?: Record<string, unknown>): string {
  if (managedTransport(protocol)) return JSON.stringify([scope?.siteId, scope?.origin]);
  if (usesSsh(protocol)) return JSON.stringify([scope?.siteId, scope?.origin, scope?.sshHostKey]);
  if (protocol === "rdp" || protocol === "vnc") return JSON.stringify([scope?.siteId, scope?.origin]);
  if (protocol !== "http-api") {
    return "";
  }

  const auth = getHttpApiCredentialAuth(scope);
  return JSON.stringify({
    origin: scope?.origin, siteId: scope?.siteId,
    mode: auth.mode,
    headerName: auth.headerName ?? null,
    queryParamName: auth.queryParamName ?? null,
    pathPrefix: auth.pathPrefix ?? null,
  });
}

function findExistingCredential(
  credentials: DeviceCredential[],
  protocol: string,
  accountLabel?: string,
  scopeJson?: Record<string, unknown>,
  adapterId?: string,
): DeviceCredential | undefined {
  const normalizedAdapter = adapterId?.trim() || "";
  const normalizedAccount = normalizeAccountLabel(accountLabel);
  const normalizedScopeKey = scopeIdentityKey(protocol, scopeJson);
  return credentials.find((credential) => (
    normalizeCredentialProtocol(credential.protocol) === protocol &&
    (credential.adapterId?.trim() || "") === normalizedAdapter &&
    (usesSsh(protocol) ? credential.accountLabel === accountLabel : normalizeAccountLabel(credential.accountLabel) === normalizedAccount) &&
    scopeIdentityKey(protocol, credential.scopeJson) === normalizedScopeKey
  ));
}

export async function storeDeviceCredential(input: StoreDeviceCredentialInput): Promise<DeviceCredential> {
  if (typeof input.secret !== "string") {
    throw new Error("Credential secret is required");
  }

  const device = stateStore.getDeviceById(input.deviceId);
  if (!device) {
    throw new Error("Device not found");
  }

  const protocol = normalizeCredentialProtocol(input.protocol);
  if (!isSupportedCredentialProtocol(protocol)) {
    throw new Error(`Unsupported credential protocol: ${input.protocol}`);
  }
  const scopeJson = mergeCredentialScope(protocol, undefined, input.scopeJson);
  if (protocol === "http-api") bindHttpOrigin(device, scopeJson);
  if (protocol === "rdp" || protocol === "vnc") {
    Object.assign(scopeJson, desktopScope(device, protocol, scopeJson.desktopPort));
  }
  const accountLabel = input.accountLabel?.trim() || undefined;
  if (managedTransport(protocol)) {
    if (!isIPv4(device.ip)) throw Error("Transport requires an IPv4 device address");
    bindTransport(device, protocol, scopeJson, input.scopeJson?.acknowledgeInsecure === true);
  }
  if (usesSsh(protocol)) {
    if (!accountLabel || !input.secret) throw Error("SSH requires a username and password");
    Object.assign(scopeJson, sshScope(device, scopeJson));
  }
  if (protocol === "http-api" && requiresHttpApiAccountLabel(scopeJson) && !accountLabel) {
    throw new Error("HTTP Basic credentials require an accountLabel username.");
  }
  const now = nowIso();
  const existing = findExistingCredential(
    stateStore.getDeviceCredentials(input.deviceId),
    protocol,
    accountLabel,
    scopeJson,
    input.adapterId,
  );
  if (usesSsh(protocol) && !existing && stateStore.getDeviceCredentials(input.deviceId).some(item =>
    item.protocol === protocol && item.accountLabel === accountLabel && item.scopeJson.origin === scopeJson.origin
    && item.scopeJson.siteId === scopeJson.siteId && item.scopeJson.sshHostKey !== scopeJson.sshHostKey)) {
    throw Error("Review and approve the replacement SSH host key on the existing credential");
  }
  const credentialId = existing?.id ?? randomUUID();
  const vaultSecretRef = existing?.vaultSecretRef ?? `device.${input.deviceId}.credential.${credentialId}`;

  const unlocked = await vault.ensureUnlocked();
  if (!unlocked) {
    throw new Error("Vault is unavailable");
  }
  await vault.setSecret(vaultSecretRef, input.secret);

  const credential: DeviceCredential = {
    id: credentialId,
    deviceId: input.deviceId,
    protocol,
    adapterId: input.adapterId?.trim() || undefined,
    vaultSecretRef,
    accountLabel,
    scopeJson,
    status: "provided",
    lastValidatedAt: usesSsh(protocol) ? undefined : existing?.lastValidatedAt,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  stateStore.upsertDeviceCredential(credential);
  await stateStore.addAction({
    actor: "user",
    kind: "config",
    message: `Stored credential for ${device.name} (${protocol})`,
    context: {
      deviceId: device.id,
      credentialId: credential.id,
      protocol,
      adapterId: credential.adapterId,
      ...(managedTransport(protocol) ? { mode: scopeJson.transportMode, port: scopeJson.transportPort, legacyUntil: scopeJson.legacyUntil } : {}),
    },
  });

  return credential;
}

export async function validateDeviceCredential(
  deviceId: string,
  credentialId: string,
): Promise<DeviceCredential> {
  const device = stateStore.getDeviceById(deviceId);
  if (!device) {
    throw new Error("Device not found");
  }

  const credential = stateStore.getDeviceCredentialById(credentialId);
  if (!credential || credential.deviceId !== deviceId) {
    throw new Error("Credential not found");
  }

  const secret = await vault.getSecret(credential.vaultSecretRef);
  const hasSecret = typeof secret === "string";
  if (!hasSecret) {
    throw new Error("Stored credential secret is missing");
  }

  const updated: DeviceCredential = {
    ...credential,
    status: credential.status === "pending" ? "pending" : "provided",
    lastValidatedAt: undefined,
    updatedAt: nowIso(),
  };
  stateStore.upsertDeviceCredential(updated);

  await stateStore.addAction({
    actor: "steward",
    kind: "diagnose",
    message: `Recorded credential ${credential.id} as available for ${device.name}`,
    context: {
      deviceId: device.id,
      credentialId: credential.id,
      protocol: credential.protocol,
      hasSecret,
      trustModel: "manual-entry-assumed-valid",
      status: updated.status,
    },
  });

  return updated;
}

export async function markCredentialValidatedFromUse(input: {
  deviceId: string;
  credentialId: string;
  actor?: "steward" | "user";
  method: string;
  expectedCredential?: DeviceCredential;
  details?: Record<string, unknown>;
}): Promise<DeviceCredential | null> {
  const credential = stateStore.getDeviceCredentialById(input.credentialId);
  if (!credential || credential.deviceId !== input.deviceId) {
    return null;
  }
  const expected = input.expectedCredential;
  if (expected && (credential.updatedAt !== expected.updatedAt || credential.vaultSecretRef !== expected.vaultSecretRef
    || credential.accountLabel !== expected.accountLabel || credential.protocol !== expected.protocol
    || scopeIdentityKey(expected.protocol, credential.scopeJson) !== scopeIdentityKey(expected.protocol, expected.scopeJson))) return null;
  const updated: DeviceCredential = {
    ...credential,
    status: "validated",
    lastValidatedAt: nowIso(),
    updatedAt: nowIso(),
  };
  stateStore.upsertDeviceCredential(updated);
  await stateStore.addAction({
    actor: input.actor ?? "steward",
    kind: "diagnose",
    message: `Validated credential ${credential.id} for ${input.deviceId} via ${input.method}`,
    context: {
      deviceId: input.deviceId,
      credentialId: credential.id,
      protocol: credential.protocol,
      method: input.method,
      ...(input.details ?? {}),
    },
  });
  return updated;
}

export async function updateDeviceCredential(input: UpdateDeviceCredentialInput): Promise<DeviceCredential> {
  const device = stateStore.getDeviceById(input.deviceId);
  if (!device) {
    throw new Error("Device not found");
  }

  const existing = stateStore.getDeviceCredentialById(input.credentialId);
  if (!existing || existing.deviceId !== input.deviceId) {
    throw new Error("Credential not found");
  }

  const nextProtocol = input.protocol ? normalizeCredentialProtocol(input.protocol) : normalizeCredentialProtocol(existing.protocol);
  if (!isSupportedCredentialProtocol(nextProtocol)) {
    throw new Error(`Unsupported credential protocol: ${input.protocol}`);
  }
  const nextAccountLabel = input.accountLabel === undefined
    ? existing.accountLabel
    : input.accountLabel.trim() || undefined;
  const nextScope = mergeCredentialScope(nextProtocol, nextProtocol === existing.protocol ? existing.scopeJson : undefined, input.scopeJson);
  if (managedTransport(nextProtocol)) {
    if (!isIPv4(device.ip)) throw Error("Transport requires an IPv4 device address");
    bindTransport(device, nextProtocol, nextScope, input.scopeJson?.acknowledgeInsecure === true);
    if (!input.secret && (existing.accountLabel !== nextAccountLabel
      || existing.scopeJson.siteId !== nextScope.siteId || existing.scopeJson.origin !== nextScope.origin)) {
      throw Error("Re-enter the password to authorize this transport target");
    }
  }
  if (usesSsh(nextProtocol)) {
    if (!nextAccountLabel || input.secret === "") throw Error("SSH requires a username and password");
    Object.assign(nextScope, sshScope(device, nextScope));
    if (usesSsh(existing.protocol) && existing.scopeJson.sshHostKey && existing.scopeJson.sshHostKey !== nextScope.sshHostKey) {
      throw Error("Review and approve the replacement SSH host key separately");
    }
    if (input.secret === undefined && (existing.accountLabel !== nextAccountLabel
      || scopeIdentityKey(nextProtocol, existing.scopeJson) !== scopeIdentityKey(nextProtocol, nextScope))) {
      throw Error("Re-enter the password to authorize this SSH target");
    }
  }
  if (nextProtocol === "http-api") {
    bindHttpOrigin(device, nextScope);
    if (input.secret === undefined && (existing.accountLabel !== nextAccountLabel || existing.protocol !== nextProtocol || existing.scopeJson.origin !== nextScope.origin
      || existing.scopeJson.siteId !== nextScope.siteId)) throw Error("Re-enter the secret to authorize this HTTPS origin");
  }
  if (nextProtocol === "rdp" || nextProtocol === "vnc") {
    Object.assign(nextScope, desktopScope(device, nextProtocol, nextScope.desktopPort));
    if (input.secret === undefined && (existing.scopeJson.origin !== nextScope.origin
      || existing.scopeJson.siteId !== nextScope.siteId || existing.accountLabel !== nextAccountLabel)) {
      throw Error("Re-enter the secret to authorize this desktop target");
    }
  }
  if (nextProtocol !== existing.protocol && input.secret === undefined) {
    throw Error("Re-enter the secret to change protocol");
  }
  if (nextProtocol === "http-api" && requiresHttpApiAccountLabel(nextScope) && !nextAccountLabel) {
    throw new Error("HTTP Basic credentials require an accountLabel username.");
  }
  // A stale operation on the old target must never read the new target's password.
  const rotateRef = input.secret !== undefined && (usesSsh(nextProtocol) || usesSsh(existing.protocol)
    || managedTransport(nextProtocol) || managedTransport(existing.protocol) || nextProtocol === "http-api" || existing.protocol === "http-api");
  const vaultSecretRef = rotateRef ? `device.${device.id}.credential.${randomUUID()}` : existing.vaultSecretRef;
  if (input.secret !== undefined) {
    const unlocked = await vault.ensureUnlocked();
    if (!unlocked) {
      throw new Error("Vault is unavailable");
    }
    await vault.setSecret(vaultSecretRef, input.secret);
  }

  const updated: DeviceCredential = {
    ...existing,
    vaultSecretRef,
    protocol: nextProtocol,
    accountLabel: nextAccountLabel,
    scopeJson: nextScope,
    lastValidatedAt: undefined,
    status: "provided",
    updatedAt: nowIso(),
  };

  stateStore.upsertDeviceCredential(updated);
  if (rotateRef) await vault.deleteSecret(existing.vaultSecretRef);
  await stateStore.addAction({
    actor: "user",
    kind: "config",
    message: `Updated credential ${updated.id} for ${device.name}`,
    context: {
      deviceId: device.id,
      credentialId: updated.id,
      protocol: updated.protocol,
      ...(managedTransport(nextProtocol) ? { mode: nextScope.transportMode, port: nextScope.transportPort, legacyUntil: nextScope.legacyUntil } : {}),
    },
  });

  return updated;
}

export async function reviewSshHostKey(deviceId: string, credentialId: string,
  approval?: { previous: string; replacement: string; updatedAt: string }, reviewerId?: string) {
  const device = stateStore.getDeviceById(deviceId);
  const credential = stateStore.getDeviceCredentialById(credentialId);
  if (!device || !credential || !matchesSshScope(device, credential, device.ip)) throw Error("No matching SSH enrollment");
  const { sshHostKey: previous, origin } = sshScope(device, credential.scopeJson);
  const { updatedAt } = credential;
  if (approval && (approval.previous !== previous || approval.updatedAt !== updatedAt || approval.replacement === previous)) {
    throw Error("Stale SSH approval. Check the server key again");
  }
  const replacement = await observeSshKey(device, credential);
  if (!approval) return { previous, replacement, updatedAt, origin };
  const current = stateStore.getDeviceCredentialById(credentialId);
  const target = stateStore.getDeviceById(deviceId);
  if (approval.replacement !== replacement || !current || !target || !matchesSshScope(target, current, device.ip)
    || current.updatedAt !== updatedAt || current.scopeJson.sshHostKey !== previous || current.scopeJson.origin !== origin
    || current.vaultSecretRef !== credential.vaultSecretRef || current.accountLabel !== credential.accountLabel
    || current.protocol !== credential.protocol || current.status !== credential.status) {
    throw Error("SSH key or enrollment changed. Review again before approving");
  }
  stateStore.upsertDeviceCredential({
    ...current, scopeJson: { ...current.scopeJson, sshHostKey: replacement },
    status: current.status === "validated" ? "provided" : current.status,
    lastValidatedAt: undefined, updatedAt: nowIso(),
  });
  await stateStore.addAction({
    actor: "user", kind: "config", message: "Approved replacement SSH host key",
    context: { deviceId, credentialId, origin, previous, replacement, reviewerId },
  });
  return { approved: true };
}

export async function deleteDeviceCredential(deviceId: string, credentialId: string): Promise<void> {
  const device = stateStore.getDeviceById(deviceId);
  if (!device) {
    throw new Error("Device not found");
  }

  const credential = stateStore.getDeviceCredentialById(credentialId);
  if (!credential || credential.deviceId !== deviceId) {
    throw new Error("Credential not found");
  }

  await vault.deleteSecret(credential.vaultSecretRef);
  stateStore.deleteDeviceCredential(credentialId);
  await stateStore.addAction({
    actor: "user",
    kind: "config",
    message: `Deleted credential ${credential.id} for ${device.name}`,
    context: {
      deviceId: device.id,
      credentialId: credential.id,
      protocol: credential.protocol,
    },
  });
}

export function redactDeviceCredential(credential: DeviceCredential): Omit<DeviceCredential, "vaultSecretRef"> {
  const { vaultSecretRef, ...rest } = credential;
  void vaultSecretRef;
  const protocol = normalizeCredentialProtocol(rest.protocol);
  return {
    ...rest,
    protocol,
    scopeJson: mergeCredentialScope(protocol, rest.scopeJson),
  };
}

