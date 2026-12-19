import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { captureArgs, captureServer, requestCapture, validCapture } from "@/lib/discovery/capture-worker";
import { authorizedCaptureInterface } from "@/lib/discovery/authorization";

const job = { name: "lab", durationSec: 1, maxPackets: 100 };
const interfaces = () => ({ lab: [{ family: "IPv4" as const, address: "192.0.2.2",
  netmask: "255.255.255.0", internal: false, mac: "", cidr: "192.0.2.2/24" }] });

it("requires explicit consent, complete grants and a real interface", () => {
  const attached = [{ name: "lab", ip: "192.0.2.2", netmask: "255.255.255.0", virtual: false }];
  const policy = { discoveryEnabled: true, discoveryAllow: ["192.0.2.0/24"], discoveryInterfaces: ["lab"] };
  expect(authorizedCaptureInterface(policy, attached)).toBeNull();
  const active = { ...policy, enablePacketIntel: true };
  expect(authorizedCaptureInterface(active, attached)).toBe("lab");
  expect(authorizedCaptureInterface({ ...active, discoveryExclude: ["192.0.2.3/32"] }, attached)).toBeNull();
  expect(captureArgs(job).slice(0, 2)).toEqual(["-i", "lab"]);
  for (const change of [{name:"any"}, {name:"1"}, {name:"other"}, {maxPackets:50001}, {durationSec:61}]) {
    expect(validCapture({...job, ...change}, interfaces())).toBeFalsy();
  }
});

it("rejects untrusted requests, bounds concurrency and aborts on disconnect without real capture", async () => {
  const directory = mkdtempSync("/tmp/steward-test-");
  const path = directory + "/worker";
  const started = new AbortController();
  const stopped = new AbortController();
  const collect = vi.fn(async (_job: typeof job, signal: AbortSignal) => {
    if (_job.durationSec === 1) return "fixture";
    started.abort();
    await once(signal, "abort");
    stopped.abort();
    return null;
  });
  const server = captureServer(collect, interfaces).listen(path);
  try {
    await once(server, "listening");
    const control = new AbortController();
    expect(await requestCapture({ ...job, name: "any" }, control.signal, path)).toBeNull();
    expect(collect).not.toHaveBeenCalled();
    expect(await requestCapture(job, control.signal, path)).toBe("fixture");
    const start = once(started.signal, "abort");
    const stop = once(stopped.signal, "abort");
    const pending = requestCapture({ ...job, durationSec: 2 }, control.signal, path);
    await start;
    expect(await requestCapture(job, control.signal, path)).toBeNull();
    control.abort();
    expect(await pending).toBeNull();
    await stop;
    expect(collect).toHaveBeenCalledTimes(2);
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
