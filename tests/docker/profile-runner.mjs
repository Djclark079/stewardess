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
async function invoke(source) {
  const socket = connect(path);
  socket.end(JSON.stringify({ source, input: { type: "server" } }));
  let response = "";
  for await (const chunk of socket) response += chunk;
  return response;
}
try {
  for (const expression of ["process.env", "require('node:fs')", "fetch('https://example.invalid')",
    "Function('return 1')()", "({valueOf:()=>1})", "1.5", "Infinity", "(()=>{while(true){}})()"]) {
    assert.equal(await invoke("module.exports.match = () => " + expression), "");
  }
  assert.equal(await invoke('module.exports.match = d => d.type === "server" ? 0.75 : 0'), "0.75");
  console.log("Passed profile runner bounds, denied APIs and recovery after timeout");
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
