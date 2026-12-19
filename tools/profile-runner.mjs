// This service belongs in its own networkless container. Never mount application state here.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const childProgram = `
  const vm = require("node:vm");
  const chunks = [];
  process.stdin.on("data", chunk => chunks.push(chunk));
  process.stdin.on("end", () => {
    try {
      const { source, input } = JSON.parse(Buffer.concat(chunks).toString());
      const script = new vm.Script('"use strict"; const module = {exports:{}};\\n' + source
        + '\\n;module.exports.match(' + JSON.stringify(input) + ')');
      const score = script.runInNewContext(Object.create(null), {
        timeout: 100, contextCodeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate",
      });
      if (Number.isFinite(score) && score >= 0 && score <= 1) process.stdout.write(String(score));
    } catch { process.exitCode = 1; }
  });
`;

// Treat the shared socket as an input boundary even when the application
// has already projected the device and verified the signed profile.
function validRequest(bytes) {
  try {
    const request = JSON.parse(bytes.toString("utf8"));
    if (!request || Object.keys(request).length !== 2 || typeof request.source !== "string"
      || Buffer.byteLength(request.source) > 12288) return false;
    const input = request.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return false;
    return Object.entries(input).every(([key, value]) => ["type", "vendor", "os"].includes(key)
      && typeof value === "string" && value.length <= (key === "type" ? 64 : 96));
  } catch {
    return false;
  }
}

export function listen(socketPath) {
  rmSync(socketPath, { force: true });
  let busy = false;
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on("error", () => socket.destroy());
    if (busy) return socket.destroy();
    const deadline = setTimeout(() => socket.destroy(), 1500);
    socket.once("close", () => clearTimeout(deadline));
    const chunks = [];
    let bytes = 0;
    socket.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > 65536) return socket.destroy();
      chunks.push(chunk);
    });
    socket.on("end", () => {
      if (busy || socket.destroyed || !bytes) return socket.destroy();
      const request = Buffer.concat(chunks);
      if (!validRequest(request)) return socket.end();
      busy = true;
      // Fresh process per request. VM restrictions are defense in depth, not the container boundary.
      const child = spawn(process.execPath,
        ["--permission", "--max-old-space-size=24", "--disable-proto=throw", "-e", childProgram],
        { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 800, killSignal: "SIGKILL" });
      let output = "";
      child.stdin.on("error", () => {});
      child.on("error", () => socket.destroy());
      child.stdout.on("data", chunk => {
        if (output.length + chunk.length > 32) child.kill("SIGKILL");
        else output += chunk.toString();
      });
      child.on("close", code => {
        busy = false;
        if (!socket.destroyed) socket.end(code === 0 ? output : "");
      });
      child.stdin.end(request);
    });
  });
  server.maxConnections = 4;
  server.listen(socketPath);
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  listen("/run/steward-profiles/runner.sock");
}
