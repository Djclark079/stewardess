import { permitsTransport } from "@/lib/credentials/transport";
import { isIPv4 } from "node:net";
import { getHttpApiCredentialAuth, type HttpApiCredentialAuthMode } from "@/lib/credentials/http-api";
import { vault } from "@/lib/security/vault";
import { stateStore } from "@/lib/state/store";
import { isLocalDevice } from "@/lib/state/site";
import type { Device, ProtocolSessionRecord } from "@/lib/state/types";

export async function resolveBrowserCredential(device: Device, target: string, username?: string): Promise<{
  credentialId?: string;
  username?: string;
  password?: string;
  unsupportedAuthMode?: HttpApiCredentialAuthMode;
}> {
  const url = new URL(target);
  if (!isLocalDevice(device) || !isIPv4(device.ip) || url.protocol !== "https:" || url.hostname !== device.ip
    || url.username || url.password) return {};
  const candidates = stateStore.getDeviceCredentials(device.id).filter(credential =>
    credential.deviceId === device.id && credential.protocol === "http-api" && !credential.adapterId
    && credential.status === "validated" && credential.scopeJson.origin === url.origin
    && credential.scopeJson.siteId === (device.siteId ?? "site.local.default")
    && (username === undefined || username === credential.accountLabel));
  const sorted = candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const selected = sorted.find((credential) => getHttpApiCredentialAuth(credential.scopeJson).mode === "basic")
    ?? sorted[0];
  if (!selected) {
    return {};
  }
  const auth = getHttpApiCredentialAuth(selected.scopeJson);
  if (auth.mode !== "basic") {
    return {
      credentialId: selected.id,
      unsupportedAuthMode: auth.mode,
    };
  }
  const secret = await vault.getSecret(selected.vaultSecretRef);
  if (secret === undefined || secret === null) {
    throw Error("Stored browser credential is unavailable");
  }
  return {
    credentialId: selected.id,
    username: selected.accountLabel?.trim(),
    password: secret,
  };
}

export function mqttSessionCredential(session: ProtocolSessionRecord, allowProvided = false) {
  const config = session.configJson;
  const device = stateStore.getDeviceById(session.deviceId);
  if (!device || !isLocalDevice(device) || !isIPv4(device.ip) || session.protocol !== "mqtt"
    || typeof config.insecureSkipVerify !== "boolean"
    || config.deviceId !== device.id || config.host !== device.ip
    || (config.scheme !== "mqtt" && config.scheme !== "mqtts")
    || typeof config.port !== "number" || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535
    || config.url !== `${config.scheme}://${device.ip}:${config.port}`) {
    throw Error("MQTT session no longer matches the device");
  }
  if (config.credentialId === undefined) return undefined;
  const credential = typeof config.credentialId === "string" && stateStore.getDeviceCredentialById(config.credentialId);
  if (!credential || credential.protocol !== "mqtt" || credential.deviceId !== device.id
    || (credential.status !== "validated" && !(allowProvided && credential.status === "provided"))
    || (credential.adapterId && credential.adapterId !== session.adapterId)
    || credential.accountLabel !== config.username) throw Error("MQTT credential no longer matches the session");
  if (!permitsTransport(device, credential, config.host, config.port, config.scheme === "mqtts", config.insecureSkipVerify === true)) {
    throw Error("Check MQTT transport and legacy approval in Credentials");
  }
  return credential;
}

export async function resolveMqttPassword(session: ProtocolSessionRecord, allowProvided = false) {
  const credential = mqttSessionCredential(session, allowProvided);
  if (!credential) return undefined;
  const password = await vault.getSecret(credential.vaultSecretRef);
  if (!password) throw Error("Stored MQTT credential is unavailable");
  return password;
}
