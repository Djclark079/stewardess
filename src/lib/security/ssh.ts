import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { Client, type ConnectConfig } from "ssh2";
import { maskSecrets } from "@/lib/llm/prompt-firewall";
import { isLocalDevice } from "@/lib/state/site";
import type { Device, DeviceCredential } from "@/lib/state/types";

export function usesSsh(protocol: string) {
  return protocol === "ssh" || protocol === "powershell-ssh";
}

export function sshScope(device: Pick<Device, "ip" | "siteId">, scope: Record<string, unknown>) {
  const { sshHostKey, sshPort = 22 } = scope;
  if (!isIPv4(device.ip) || typeof sshPort !== "number" || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw Error("SSH requires a device IPv4 address and a valid port");
  }
  if (typeof sshHostKey !== "string" || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(sshHostKey)
    || Buffer.from(sshHostKey.slice(7), "base64").toString("base64") !== sshHostKey.slice(7) + "=") {
    throw Error("Enter the SHA256 host fingerprint verified through the device console");
  }
  return { sshHostKey, sshPort, origin: `ssh://${device.ip}:${sshPort}`, siteId: device.siteId ?? "site.local.default" };
}

export function matchesSshScope(device: Device, credential: DeviceCredential, host: string, port?: number) {
  if (!isLocalDevice(device) || !usesSsh(credential.protocol) || !credential.accountLabel?.trim() || credential.deviceId !== device.id || host !== device.ip) return false;
  try {
    const scope = sshScope(device, credential.scopeJson);
    return scope.siteId === credential.scopeJson.siteId && scope.origin === credential.scopeJson.origin
      && scope.sshPort === credential.scopeJson.sshPort && (port === undefined || scope.sshPort === port);
  } catch {
    return false;
  }
}

const algorithms: ConnectConfig["algorithms"] = { serverHostKey: ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "rsa-sha2-512", "rsa-sha2-256"] };

function fingerprint(key: Buffer) {
  return "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
}

// Only an already enrolled device can be checked. Reject the handshake before user authentication.
export function observeSshKey(device: Device, credential: DeviceCredential): Promise<string> {
  if (!matchesSshScope(device, credential, device.ip)) throw Error("SSH enrollment no longer matches the device");
  const { sshPort } = sshScope(device, credential.scopeJson);
  return new Promise((resolve, reject) => {
    const client = new Client();
    const timer = setTimeout(fail, 8000);
    function fail() {
      clearTimeout(timer);
      client.destroy();
      reject(Error("Could not read the SSH host key"));
    }
    client.on("error", fail).once("close", fail);
    try {
      client.connect({
        host: device.ip, port: sshPort, algorithms, readyTimeout: 8000,
        username: "host-key-review", authHandler: [],
        hostVerifier: (key: Buffer) => {
          clearTimeout(timer);
          resolve(fingerprint(key));
          return false;
        },
      });
    } catch {
      fail();
    }
  });
}

type Result = { ok: boolean; stdout: string; stderr: string; code: number; started: boolean };

export function runPinnedSsh(input: {
  device: Device; credential: DeviceCredential; host: string; port?: number;
  secret: string; command: string; timeoutMs: number;
}): Promise<Result> {
  const { device, credential, host, secret, command, timeoutMs } = input;
  return new Promise((resolve) => {
    const client = new Client();
    let done = false;
    let started = false;
    let mismatch = false;
    const timer = setTimeout(() => fail("SSH timed out"), timeoutMs);
    function finish(result: Result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.destroy();
      resolve(result);
    }
    function fail(message: string) {
      finish({ ok: false, started, code: -1, stdout: "", stderr: mismatch ? "SSH host fingerprint mismatch. Verify the device console before re-enrolling." : message });
    }
    if (!matchesSshScope(device, credential, host, input.port) || !secret || !command.trim()) return fail("SSH enrollment or command missing");
    const { sshHostKey, sshPort } = sshScope(device, credential.scopeJson);
    client.on("error", () => fail("SSH connection or authentication failed"));
    client.on("close", () => fail("SSH connection closed unexpectedly"));
    client.once("ready", () => {
      if (done) return;
      started = true;
      client.exec(command, (error, stream) => {
        if (error) return fail("SSH execution request failed");
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let size = 0;
        const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
          size += chunk.length;
          if (size > 1024 * 1024) return fail("SSH output exceeded 1 MiB");
          chunks.push(chunk);
        };
        const clean = (chunks: Buffer[]) => maskSecrets(Buffer.concat(chunks).toString().replaceAll(secret, "[REDACTED]"));
        stream.on("data", collect(stdout));
        stream.stderr.on("data", collect(stderr));
        stream.on("error", () => fail("SSH channel failed"));
        stream.stderr.on("error", () => fail("SSH error channel failed"));
        stream.on("close", (code?: number) => {
          if (typeof code !== "number") return fail("SSH closed without an exit status");
          finish({ ok: code === 0, started, code, stdout: clean(stdout), stderr: clean(stderr) });
        });
        stream.end();
      });
    });
    try {
      client.connect({
        host, port: sshPort, username: credential.accountLabel, password: secret,
        authHandler: ["password"], readyTimeout: timeoutMs,
        algorithms,
        hostVerifier: (key: Buffer) => {
          mismatch = fingerprint(key) !== sshHostKey;
          return !done && !mismatch;
        },
      });
    } catch {
      fail("SSH connection failed");
    }
  });
}
