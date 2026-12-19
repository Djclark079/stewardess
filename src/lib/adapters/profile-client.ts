import { createHash, verify } from "node:crypto";
import { connect } from "node:net";
import { validSignerKey } from "@/lib/packs/signing";
import type { PackSignerRecord } from "@/lib/autonomy/types";
import type { AdapterManifest, StewardAdapter } from "./types";

export function profilePayload(manifest: AdapterManifest, source: string) {
  return JSON.stringify(["stewardess.profile.v1", manifest.id, manifest.version,
    manifest.name, manifest.runner?.signerId, createHash("sha256").update(source).digest("hex")]);
}

async function score(payload: string): Promise<number | null> {
  if (Buffer.byteLength(payload) > 65536) return null;
  return new Promise(resolve => {
    const socket = connect("/run/steward-profiles/runner.sock");
    const timer = setTimeout(() => socket.destroy(), 1500);
    let text = "";
    socket.on("error", () => socket.destroy());
    socket.on("data", chunk => {
      if (text.length + chunk.length > 32) socket.destroy();
      else text += chunk.toString();
    });
    socket.on("end", () => {
      const value = Number(text);
      if (value > 0 && value <= 1 && String(value) === text) resolve(value);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(null);
    });
    socket.end(payload);
  });
}

// One child at a time in the networkless runner. Bound local contention before
// opening a socket and recheck the signer when a waiting request reaches the front.
let running = false;
const waiting = new Set<() => void>();

async function acquireSlot() {
  if (!running) {
    running = true;
    return true;
  }
  if (waiting.size >= 3) return false;
  return new Promise<boolean>(resolve => {
    const admit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiting.delete(admit);
      resolve(false);
    }, 1000);
    waiting.add(admit);
  });
}

function releaseSlot() {
  const next = waiting.values().next().value;
  if (!next) {
    running = false;
    return;
  }
  waiting.delete(next);
  next();
}

export function isolatedProfile(manifest: AdapterManifest, source: string,
  lookup: (id: string) => PackSignerRecord | undefined, invoke = score): StewardAdapter {
  const runner = manifest.runner ? { ...manifest.runner } : undefined;
  const id = manifest.id;
  if (!runner || runner.sdk !== "stewardess.profile.v1" || manifest.entry !== "index.js"
    || manifest.provides.length !== 1 || manifest.provides[0] !== "profile"
    || manifest.webFlows?.length || manifest.toolSkills?.length || manifest.configSchema?.length
    || !/^[a-z0-9][a-z0-9.-]{1,95}$/.test(manifest.id) || Buffer.byteLength(source) > 12288) {
    throw Error("Custom adapters require a signed profile v1 package");
  }
  const payload = Buffer.from(profilePayload(manifest, source));
  const signature = Buffer.from(runner.signature, "base64");
  const authorized = () => {
    const signer = lookup(runner.signerId);
    return signer?.id === runner.signerId && signer.enabled && signer.trustScope === "trusted"
      && signer.algorithm === "ed25519" && validSignerKey(signer.publicKeyPem)
      && signature.length === 64 && signature.toString("base64") === runner.signature
      && verify(null, payload, signer.publicKeyPem, signature);
  };
  if (!authorized()) throw Error("Profile signer or signature is invalid");
  return {
    async match(device, context) {
      const permitted = () => (context.isCurrent?.() ?? true) && authorized();
      if (!permitted() || !await acquireSlot()) return null;
      try {
        if (!permitted()) return null;
        const input = { type: String(device.type).slice(0, 64), vendor: device.vendor?.slice(0, 96),
          os: device.os?.slice(0, 96) };
        const confidence = await invoke(JSON.stringify({ source, input }));
        if (typeof confidence !== "number" || !Number.isFinite(confidence)
          || confidence <= 0 || confidence > 1 || !permitted()) return null;
        return { profileId: id, adapterId: id, kind: "supporting",
          confidence, summary: "Signed isolated profile match" };
      } finally {
        releaseSlot();
      }
    },
  };
}
