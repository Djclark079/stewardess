import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { once } from "node:events";
import { listen } from "../../tools/profile-runner.mjs";

const dir = mkdtempSync(join(tmpdir(), "runner-"));
const path = join(dir, "test.sock");
const server = listen(path);
await once(server, "listening");
async function invoke(source, input = { type: "server" }) {
  const socket = connect(path);
  socket.end(JSON.stringify({ source, input }));
  let response = "";
  for await (const chunk of socket) response += chunk;
  return response;
}
try {
  const constant = "module.exports.match = () => 0.25";
  for (const input of [null, [], { ip: "192.0.2.1" }, { metadata: {} }, { vendor: 7 },
    { type: "x".repeat(65) }, { os: "x".repeat(97) }]) {
    assert.equal(await invoke(constant, input), "");
  }
  assert.equal(await invoke(constant + " ".repeat(12288)), "");
  assert.equal(await invoke(constant, { type: "server", os: "fixture", vendor: "test" }), "0.25");
  for (const expression of ["process.env", "require('node:fs')", "fetch('https://example.invalid')",
    "Function('return 1')()", "({valueOf:()=>1})", "1.5", "Infinity", "(()=>{while(true){}})()"]) {
    assert.equal(await invoke("module.exports.match = () => " + expression), "");
  }
  assert.equal(await invoke('module.exports.match = d => d.type === "server" ? 0.75 : 0'), "0.75");
  // Partial requests must expire without blocking future evaluations.
  const idle = Array.from({ length: 4 }, () => connect(path));
  const signal = AbortSignal.timeout(5000);
  let overflow;
  try {
    const closed = idle.map(socket => once(socket, "close", { signal }));
    await Promise.all(idle.map(socket => once(socket, "connect", { signal })));
    for (const socket of idle) socket.write("{");
    overflow = connect(path);
    const dropped = once(overflow, "close", { signal });
    overflow.resume();
    await dropped;
    assert.ok(idle.every(socket => !socket.destroyed));
    await Promise.all(closed);
  } finally {
    for (const socket of idle) socket.destroy();
    overflow?.destroy();
  }
  assert.equal(await invoke(constant), "0.25");
  assert.equal(await invoke("globalThis.fixture = 1; " + constant), "0.25");
  assert.equal(await invoke("module.exports.match = () => globalThis.fixture ?? 0"), "0");
  console.log("Passed connection limits, idle expiry and separation between requests");
  console.log("Passed profile runner bounds, denied APIs and recovery after timeout");
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
