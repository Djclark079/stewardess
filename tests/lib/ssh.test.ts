import { createHash } from "node:crypto";
import { Server, utils } from "ssh2";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewSshHostKey } from "@/lib/adoption/credentials";
import { runPinnedSsh, sshScope } from "@/lib/security/ssh";
import type { Device, DeviceCredential } from "@/lib/state/types";

const store = vi.hoisted(() => ({
  getDeviceById: vi.fn(), getDeviceCredentialById: vi.fn(), upsertDeviceCredential: vi.fn(), addAction: vi.fn(),
}));
vi.mock("@/lib/state/store", () => ({ stateStore: store }));
vi.mock("@/lib/security/vault", () => ({ vault: {} }));

const device = { id: "test", ip: "127.0.0.1" } as Device;
const secret = "simulator-only";
let credential: DeviceCredential;
let server: Server;
let observed: string;
let attempts: string[];
let commands: string[];
beforeEach(async () => {
  vi.clearAllMocks();
  attempts = [];
  commands = [];
  const key = utils.generateKeyPairSync("ed25519");
  const parsed = utils.parseKey(key.private);
  if (parsed instanceof Error || Array.isArray(parsed)) throw Error("Invalid test key");
  observed = "SHA256:" + createHash("sha256").update(parsed.getPublicSSH()).digest("base64").slice(0, -1);
  server = new Server({ hostKeys: [key.private] }, client => {
    client.on("error", () => {});
    client.on("authentication", ctx => {
      attempts.push(ctx.method);
      if (ctx.method === "password" && ctx.password === secret && ctx.username === "fixture") ctx.accept();
      else ctx.reject();
    });
    client.on("ready", () => client.on("session", accept => {
      accept().on("exec", (open, _reject, info) => {
        commands.push(info.command);
        const channel = open();
        if (info.command === "timeout") return;
        if (info.command === "large") channel.write(Buffer.alloc(1024 * 1024 + 1));
        channel.write("result " + secret);
        channel.stderr.write("warning " + secret);
        if (info.command !== "missing") channel.exit(info.command === "failure" ? 7 : 0);
        channel.end();
      });
    }));
  });
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, device.ip, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing simulator port");
  credential = {
    id: "test-id", deviceId: device.id, protocol: "ssh", status: "validated", accountLabel: "fixture",
    scopeJson: sshScope(device, { sshHostKey: observed, sshPort: address.port }),
    createdAt: "2026-01-01", updatedAt: "2026-01-01", vaultSecretRef: "test",
  };
  store.getDeviceById.mockReturnValue(device);
  store.getDeviceCredentialById.mockReturnValue(credential);
});
afterEach(() => { server?.close(); });

function run(command: string, timeoutMs = 3000) {
  return runPinnedSsh({ device, credential, secret, command, host: device.ip, timeoutMs });
}

it("checks the key before password authentication and redacts reflected secrets", async () => {
  const result = await run("fixture");
  expect(result).toMatchObject({ ok: true, code: 0 });
  expect(result.stdout).toContain("result");
  expect(result.stderr).toContain("warning");
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(attempts).toEqual(["password"]);
  expect(commands).toEqual(["fixture"]);
});

it("blocks changed keys until an independent, explicit approval and recheck", async () => {
  const previous = "SHA256:" + "A".repeat(43);
  credential.scopeJson.sshHostKey = previous;
  expect((await run("fixture")).stderr).toContain("fingerprint mismatch");
  const review = await reviewSshHostKey(device.id, credential.id);
  const approval = { previous, replacement: observed, updatedAt: credential.updatedAt };
  expect(review).toMatchObject(approval);
  expect(store.upsertDeviceCredential).not.toHaveBeenCalled();
  await expect(reviewSshHostKey(device.id, credential.id, { ...approval, previous: observed })).rejects.toThrow("Stale");
  await expect(reviewSshHostKey(device.id, credential.id, { ...approval, replacement: "SHA256:" + "C".repeat(42) + "A" })).rejects.toThrow("changed");
  expect(store.upsertDeviceCredential).not.toHaveBeenCalled();
  await reviewSshHostKey(device.id, credential.id, approval);
  expect(attempts).toEqual([]);
  expect(commands).toEqual([]);
  expect(store.addAction).toHaveBeenCalledWith(expect.objectContaining({ context: expect.objectContaining({ previous, replacement: observed }) }));
  credential = store.upsertDeviceCredential.mock.calls[0][0];
  expect(credential.status).toBe("provided");
  expect((await run("fixture")).ok).toBe(true);
});

it.each(["missing", "failure", "timeout", "large"])("fails closed on %s", async command => {
  const result = await run(command, command === "timeout" ? 350 : 3000);
  expect(result.ok).toBe(false);
  expect(result.code).toBe(command === "failure" ? 7 : -1);
  expect(JSON.stringify(result)).not.toContain(secret);
});
