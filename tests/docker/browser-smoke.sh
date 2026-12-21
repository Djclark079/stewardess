#!/bin/sh
# Run on the Linux AMD64 Docker host against a locally built image.
set -eu
image=${1:?Supply a local image tag}
test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
umask 077
work=$(mktemp -d)
id=
cleanup() {
  if [ -n "$id" ]; then docker stop -t 2 "$id" >/dev/null || true; fi
  rm -f "$work/test-key" "$work/server.crt" "$work/server.pem"
  rmdir "$work"
}
trap cleanup EXIT
openssl rand -hex 32 > "$work/test-key"
# All keys are disposable, local to the isolated fixture.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=steward.test" \
  -addext "subjectAltName=DNS:steward.test" -keyout "$work/server.pem" -out "$work/server.crt" 2>/dev/null
chmod 0444 "$work/test-key" "$work/server.crt" "$work/server.pem"
id=$(docker run --pull never --rm -d --network none --cap-drop ALL \
  --tmpfs /app/.steward:uid=1001,gid=1001,mode=0700 \
  -v "$work/server.pem:/tmp/server.pem:ro" -v "$work/server.crt:/tmp/server.crt:ro" \
  -v "$work/test-key:/run/secrets/steward_vault_key:ro" "$image")
docker exec -i "$id" node - "${2:-http}" <<'JS'
const { chromium } = require("playwright");
const fs = require("node:fs");
const http = require("node:http");
const assert = require("node:assert/strict");
const key = crypto.randomUUID();
const secure = process.argv[2] === "https";
const base = secure ? "https://steward.test:3443" : "http://steward.test:3000";
const cert = fs.readFileSync("/tmp/server.crt");
const { createHash, X509Certificate } = require("node:crypto");
const pin = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
const proxy = require("node:https").createServer({ cert, key: fs.readFileSync("/tmp/server.pem") }, (req, res) => {
  const upstream = http.request({
    host: "127.0.0.1", port: 3000, path: req.url, method: req.method,
    headers: { ...req.headers, host: "steward.test:3443", "x-forwarded-host": "steward.test:3443", "x-forwarded-proto": "https" },
  }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
    res.on("close", () => response.destroy());
  });
  upstream.on("error", () => res.destroy());
  req.pipe(upstream);
});
// Synthetic guacd speaks only the handshake. It never opens a device connection.
const net = require("node:net");
let handshakes = 0;
const desktop = net.createServer(socket => {
  handshakes++;
  socket.on("error", () => socket.destroy());
  let buffer = "";
  socket.on("data", chunk => {
    buffer += chunk.toString();
    const records = buffer.split(";");
    buffer = records.pop();
    for (const record of records) {
      if (record.startsWith("6.select,")) socket.write("4.args,8.hostname;");
      if (record.startsWith("7.connect,")) socket.write("5.ready,7.fixture;4.size,1.0,3.800,3.600;4.sync,1.1;");
    }
  });
});
let upgrades = 0;
proxy.on("upgrade", (req, client, head) => {
  if (!req.url.startsWith("/steward-viewer/?") || req.headers.origin !== base) return client.destroy();
  const upstream = net.connect(3001, "127.0.0.1", () => {
    upgrades++;
    upstream.write("GET " + req.url + " HTTP/1.1\r\n" + Object.entries(req.headers)
      .filter(([key]) => key !== "cookie").map(([key,value]) => key + ": " + value).join("\r\n") + "\r\n\r\n");
    upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
  client.on("error", () => upstream.destroy());
  client.on("close", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  upstream.on("close", () => client.destroy());
});
let sawStream = false;
let receivedHistory = false;
let rejectedParameter = false;
const fake = http.createServer((req, res) => {
  if (req.headers.authorization !== "Bearer " + key) {
    res.writeHead(401);
    return res.end();
  }
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "test-alias" }] }));
  if (req.url !== "/v1/chat/completions") {
    res.writeHead(404);
    return res.end();
  }
  let raw = "";
  req.on("data", chunk => raw += chunk);
  req.on("end", () => {
    const body = JSON.parse(raw);
    if (Object.hasOwn(body, "temperature")) {
      rejectedParameter = true;
      res.writeHead(400);
      return res.end();
    }
    const meta = { id: "chatcmpl-local", created: Math.floor(Date.now()/1000), model: "test-alias" };
    const message = { role: "assistant", content: "Synthetic reply confirmed" };
    if (!body.stream) {
      return res.end(JSON.stringify({ ...meta, object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: "stop" }] }));
    }
    sawStream = true;
    if (raw.includes("Drop the provider connection")) {
      res.setHeader("Content-Type", "text/event-stream");
      res.write("data: " + JSON.stringify({ ...meta, object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "Incomplete fixture" }, finish_reason: null }] }) + "\n\n");
      setTimeout(() => res.destroy(), 300);
      return;
    }
    if (raw.includes("Hold this synthetic reply")) {
      receivedHistory = body.messages.some(m => m.role === "assistant"
        && JSON.stringify(m.content).includes("Printer-017")
        && JSON.stringify(m.content).includes("No fixture matches."))
        && !raw.includes("private-output-marker")
        && raw.includes("Pending approvals: 0") && raw.includes("Discovery enabled: false");
      res.setHeader("Content-Type", "text/event-stream");
      res.write("data: " + JSON.stringify({ ...meta, object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "Partial fixture" }, finish_reason: null }] }) + "\n\n");
      const timer = setTimeout(() => res.end("data: [DONE]\n\n"), 15000);
      res.on("close", () => clearTimeout(timer));
      return;
    }
    res.setHeader("Content-Type", "text/event-stream");
    for (const choice of [
      { index: 0, delta: message, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "stop" },
    ]) {
      res.write("data: " + JSON.stringify({ ...meta, object: "chat.completion.chunk", choices: [choice] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
});

async function smoke() {
  await new Promise(resolve => fake.listen(0, "127.0.0.1", resolve));
  for (let i = 0; i < 60; i++) {
    if (await fetch("http://127.0.0.1:3000/api/health").then(r => r.ok).catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (secure) await new Promise(resolve => proxy.listen(3443, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, args: [
    ...(secure ? ["--ignore-certificate-errors-spki-list=" + pin] : []),
    "--host-resolver-rules=MAP steward.test 127.0.0.1", "--no-proxy-server",
  ] });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.name));
    page.on("response", r => {
      if (r.status() === 401 && r.url() === base + "/api/chat/sessions") errors.push("Unauthorized chat fetch");
    });
    await page.goto(base + "/access?next=/settings");
    await page.locator("#setup-code").waitFor();
    assert.equal(await page.evaluate(() => window.isSecureContext || !!crypto.randomUUID), secure);
    const inputs = page.locator("input");
    await inputs.nth(0).fill("testowner");
    await inputs.nth(1).fill("Test Owner");
    await inputs.nth(2).fill(crypto.randomUUID());
    await page.locator("#setup-code").fill(fs.readFileSync("/app/.steward/setup-code", "utf8").trim());
    await page.getByRole("button", { name: "Create Owner" }).click();
    await page.waitForURL(base + "/settings");
    const cookie = (await page.context().cookies()).find(c => c.name === "steward_session");
    assert.ok(cookie?.httpOnly && cookie.sameSite === "Lax");
    assert.equal(cookie.secure, secure);
    const stream = await page.evaluate(async () => {
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 10000);
      try {
        const response = await fetch("/api/state/stream", { signal: abort.signal });
        const chunk = await response.body.getReader().read();
        return response.ok && new TextDecoder().decode(chunk.value).startsWith("event: patch");
      } finally { clearTimeout(timeout); abort.abort(); }
    });
    assert.equal(stream, true);
    await page.getByRole("combobox").first().click();
    await page.getByRole("option", { name: /Custom/ }).click();
    await page.locator("#provider-url").fill("http://127.0.0.1:" + fake.address().port + "/v1");
    await page.locator("#provider-key").fill(key);
    await page.getByTitle("Test connection and load models").click();
    await page.locator("#provider-model").getByText("test-alias").waitFor();
    await page.getByLabel("Temperature").selectOption("omit");
    await page.getByRole("button", { name: "Save", exact: true }).first().click();
    await page.getByText("Configuration saved.").waitFor();
    const missions = ["First fixture", "Selected fixture"].map((title, index) => ({
      id: "fixture/" + index, title, summary: "Test mission", kind: "availability-guardian",
      status: "active", priority: "medium", cadenceMinutes: 10, targetJson: {}, openInvestigations: [],
    }));
    await page.route("**/api/missions", route => route.fulfill({ json: { missions } }));
    await page.goto(base + "/");
    await page.getByText("No devices yet", { exact: true }).first().waitFor();
    await page.getByRole("link", { name: /Selected fixture/ }).click();
    await page.getByRole("row", { name: /Selected fixture/ }).first().waitFor();
    assert.equal(await page.getByRole("row", { name: /First fixture/ }).count(), 0);
    await page.getByRole("link", { name: "View all missions" }).first().click();
    await page.getByRole("row", { name: /First fixture/ }).first().waitFor();
    await page.unroute("**/api/missions");
    console.log("Passed dashboard mission selection and return to full list");

    for (const path of ["/topology", "/incidents", "/activity"]) {
      await page.goto(base + path);
      if (path === "/activity") await page.getByRole("tab", { name: /Scanner Runs/ }).click();
      await page.getByText(/Discovery is disabled. Review prerequisites/).first().waitFor();
      assert.equal(await page.getByText(/Run a scanner cycle|Trigger a cycle/).count(), 0);
    }
    await page.goto(base + "/discovery");
    await page.getByText(/Discovery is disabled/).first().waitFor();
    assert.equal(await page.getByRole("button", { name: "Run Cycle" }).isDisabled(), true);
    await page.getByRole("link", { name: "Discovery settings" }).click();
    await page.getByRole("heading", { name: "Discovery Scope" }).first().waitFor();
    assert.equal(await page.getByLabel("Allow discovery within authorized networks").first().isChecked(), false);
    const observation = page.getByRole("tab", { name: "Observation" });
    await observation.nth(1).waitFor({ state: "detached" });
    await observation.click();
    await page.waitForURL(base + "/settings?tab=observation");
    await page.reload();
    await page.getByRole("tab", { name: "Observation", selected: true }).first().waitFor();
    assert.equal(await page.getByLabel(/Enable packet intelligence/).first().isChecked(), false);
    await page.goBack();
    await page.getByRole("tab", { name: "Discovery", selected: true }).first().waitFor();
    console.log("Passed empty inventory, disabled guidance and settings history");

    // The first snapshot and the stream must expose the same ordered window.
    const audit = new (require("node:sqlite").DatabaseSync)("/app/.steward/steward_audit.db");
    try {
      audit.exec(`PRAGMA busy_timeout=5000;
        WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<2010)
        INSERT INTO audit_events(id,at,actor,kind,message,createdAt)
        SELECT printf('fixture-%04d', n), '2025-01-01', 'user', 'diagnose', 'Fixture', '2025-01-01' FROM rows`);
    } finally { audit.close(); }
    const counts = await page.evaluate(async () => {
      const snapshot = await (await fetch("/api/state")).json();
      const reader = (await fetch("/api/state/stream")).body.pipeThrough(new TextDecoderStream()).getReader();
      let data = "";
      try {
        while (!data.includes("\n\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Incomplete state patch");
          data += chunk.value;
        }
      } finally { await reader.cancel(); }
      const live = JSON.parse(data.split("\n")[1].slice(6)).sections.actions;
      const ids = rows => rows.filter(row => row.id.startsWith("fixture-")).map(row => row.id);
      return [snapshot.actions.length, live.length, JSON.stringify(ids(snapshot.actions)) === JSON.stringify(ids(live))];
    });
    assert.deepEqual(counts, [2000, 2000, true]);
    await page.goto(base + "/activity");
    await page.getByText(/most recent actions/).waitFor();
    await page.getByText("Page 1 / 100", { exact: true }).waitFor();
    console.log("Passed consistent activity window and visible history limit");

    await page.goto(base + "/chat");
    assert.equal(await page.title(), "Stewardess");
    const composer = page.getByPlaceholder("Ask Stewardess anything about your environment...");
    await composer.fill("password=private-marker");
    await page.getByText(/Remove credentials before sending/).waitFor();
    assert.equal(await page.getByRole("button", { name: "Send message" }).isDisabled(), true);
    await composer.press("Enter");
    assert.equal(await composer.inputValue(), "password=private-marker");
    assert.equal(sawStream, false);
    await composer.fill("Please say hello");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.getByText("Synthetic reply confirmed", { exact: true }).first().waitFor();
    assert.ok(sawStream && !rejectedParameter);
    assert.deepEqual(errors, []);
    console.log("Passed enrollment, secure cookie policy, state stream and chat", secure ? "HTTPS" : "HTTP");

    // Simulate a persisted read without running a tool or contacting any devices.
    const historyDb = new (require("node:sqlite").DatabaseSync)("/app/.steward/steward_state.db");
    try {
      const result = historyDb.prepare(`UPDATE chat_messages SET metadata = json_set(metadata, '$.toolEvents', json(?))
        WHERE role = 'assistant' AND content = 'Synthetic reply confirmed'`).run(JSON.stringify([{
          id: "fixture-read", toolName: "steward_query_network", status: "completed",
          summary: "No fixture matches.", inputPreview: JSON.stringify({ query: "Printer-017" }),
          outputPreview: "private-output-marker",
        }]));
      assert.equal(result.changes, 1);
    } finally {
      historyDb.close();
    }

    // The old assistant response must not acknowledge a later failed turn.
    await composer.fill("Hold this synthetic reply");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.getByText("Partial fixture", { exact: true }).first().waitFor();
    assert.ok(receivedHistory, "Expected sanitized tool history and current operational counts");
    const cancel = page.waitForResponse(r => r.url() === base + "/api/chat/cancel");
    await page.getByRole("button", { name: "Interrupt response" }).click();
    const stopped = await cancel;
    assert.ok(stopped.ok());
    await page.getByRole("button", { name: "Send message" }).waitFor();
    assert.equal(await composer.inputValue(), "");
    const savedThread = await page.evaluate(async id => {
      const response = await fetch("/api/chat/sessions/" + encodeURIComponent(id));
      const { messages } = await response.json();
      return messages.filter(m => m.role === "user" && m.content === "Hold this synthetic reply").length;
    }, stopped.request().postDataJSON().sessionId);
    assert.equal(savedThread, 1);
    console.log("Passed partial stream cancellation and saved-turn reconciliation");

    const failedPost = page.waitForResponse(response =>
      response.url() === base + "/api/chat" && response.request().method() === "POST");
    await page.route("**/api/chat", route => route.fulfill({ status: 503, body: "unavailable" }));
    await composer.fill("Keep this draft");
    await page.getByRole("button", { name: "Send message" }).click();
    const initialFailure = await failedPost;
    assert.equal(initialFailure.status(), 503);
    await page.getByText(/Delivery could not be confirmed/).waitFor();
    const retryPost = page.waitForResponse(r => r.url() === base + "/api/chat" && r.request().method() === "POST");
    await page.getByRole("button", { name: "Send message" }).click();
    const retried = await retryPost;
    const originalTurn = initialFailure.request().postDataJSON();
    assert.ok(originalTurn.deliveryId);
    assert.equal(retried.request().postDataJSON().deliveryId, originalTurn.deliveryId);
    assert.equal(retried.request().postDataJSON().sessionId, originalTurn.sessionId);
    await page.getByText(/Delivery could not be confirmed/).waitFor();
    await page.unroute("**/api/chat");
    assert.equal(await composer.inputValue(), "Keep this draft");
    const firstThread = page.locator("button[title]").filter({ hasText: /Please say hello|Synthetic reply confirmed|New Chat/i }).first();
    const firstTitle = await firstThread.getAttribute("title");
    assert.ok(firstTitle);
    await page.getByRole("button", { name: "New Chat", exact: true }).first().click();
    await page.getByTitle("New Chat", { exact: true }).first().waitFor();
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
    assert.equal(await composer.inputValue(), "");
    assert.equal(await page.getByText(/Delivery could not be confirmed/).count(), 0);
    await composer.fill("Different thread");
    await page.getByTitle(firstTitle, { exact: true }).last().click();
    assert.equal(await composer.inputValue(), "Keep this draft");
    await page.getByText(/Delivery could not be confirmed/).waitFor();
    await page.getByTitle("New Chat", { exact: true }).first().click();
    assert.equal(await composer.inputValue(), "Different thread");
    console.log("Passed per-thread draft and failed delivery isolation");

    const dropped = await page.evaluate(async ({sessionId, deliveryId}) => {
      const input = "Drop the provider connection";
      const submit = () => fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, input, stream: true, deliveryId }) });
      const events = (await (await submit()).text()).trim().split("\n").map(line => JSON.parse(line));
      const duplicate = await submit();
      const { messages } = await (await fetch("/api/chat/sessions/" + encodeURIComponent(sessionId))).json();
      return {
        errors: events.filter(e => e.type === "error").length,
        completed: events.some(e => e.type === "finish"),
        recorded: messages.filter(m => m.role === "user" && m.content === input).length,
        interrupted: messages.some(m => m.role === "assistant" && m.error && m.metadata?.interrupted),
        duplicate: duplicate.status,
      };
    }, { sessionId: stopped.request().postDataJSON().sessionId, deliveryId: crypto.randomUUID() });
    assert.deepEqual(dropped, { errors: 1, completed: false, recorded: 1, interrupted: true, duplicate: 409 });
    console.log("Passed provider disconnect and duplicate delivery checks");

    if (secure) {
      await new Promise(resolve => desktop.listen(4822, "127.0.0.1", resolve));
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync("/app/.steward/steward_state.db");
      db.exec("PRAGMA busy_timeout=5000; INSERT INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt,protocols) VALUES ('fixture-viewer','Fixture','192.0.2.1','server','online',1,datetime('now'),datetime('now'),datetime('now'),'[\"vnc\"]')");
      db.exec("INSERT INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt,protocols) VALUES ('fixture-ssh','Replacement','127.0.0.1','server','online',1,datetime('now'),datetime('now'),datetime('now'),'[\"ssh\"]')");
      db.close();
      const grant = await page.evaluate(async () => {
        const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        const { settings } = await (await fetch("/api/settings/system")).json();
        if (!(await post("/api/settings/system", { ...settings, viewerProxyPath: true })).ok) throw Error("Proxy setting failed");
        const result = await post("/api/remote-desktop/sessions", { deviceId: "fixture-viewer", mode: "observe", protocol: "vnc" });
        if (!result.ok) throw Error("Viewer grant failed " + result.status);
        return (await result.json()).viewerPath;
      });
      const viewer = await context.newPage();
      viewer.setDefaultTimeout(15000);
      const phases = [];
      viewer.on("pageerror", error => phases.push(error.name));
      viewer.on("websocket", ws => phases.push(new URL(ws.url()).pathname === "/steward-viewer/" ? "proxy" : "other"));
      try {
        const document = await viewer.goto(base + grant);
        phases.push(document.status());
        if (await viewer.getByText("Remote desktop unavailable", { exact: true }).count()) phases.push("bootstrap-rejected");
        await viewer.locator('[data-steward-remote-status="connected"]').waitFor();
        assert.equal(upgrades, 1);
        await Promise.all([viewer.waitForEvent("load"), viewer.getByRole("button", { name: "Reconnect" }).click()]);
        await viewer.locator('[data-steward-remote-status="connected"]').waitFor();
        assert.equal(upgrades, 2);
      } catch {
        console.log("Viewer stages", phases, "status elements", await viewer.locator("[data-steward-remote-status]").count());
        throw Error("Isolated viewer handshake failed after " + upgrades + " upgrades and " + handshakes + " guacd connections");
      } finally { await viewer.close(); }
      console.log("Passed HTTPS viewer upgrade and fresh reconnect against simulated guacd");
      const { Server, utils } = require("ssh2");
      const host = utils.generateKeyPairSync("ed25519");
      const fingerprint = "SHA256:" + createHash("sha256").update(utils.parseKey(host.private).getPublicSSH()).digest("base64").slice(0, -1);
      let attempts = 0;
      const ssh = new Server({ hostKeys: [host.private] }, client => {
        client.on("error", () => {});
        client.on("authentication", ctx => { attempts++; ctx.reject(); });
      });
      await new Promise(resolve => ssh.listen(0, "127.0.0.1", resolve));
      try {
        const status = await page.evaluate(async sshPort => (await fetch("/api/devices/fixture-ssh/credentials", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol: "ssh", accountLabel: "fixture-admin", secret: crypto.randomUUID(),
            scopeJson: { sshPort, sshHostKey: "SHA256:" + "A".repeat(43) } }),
        })).status, ssh.address().port);
        assert.equal(status, 201);
        await page.goto(base + "/devices/fixture-ssh");
        await page.getByRole("tab", { name: "Manage", exact: true }).click();
        await page.getByRole("tab", { name: "Access", exact: true }).click();
        await page.locator("li").filter({ hasText: "fixture-admin" }).getByRole("button", { name: "Edit", exact: true }).click();
        await page.getByRole("button", { name: "Check server key" }).click();
        await page.getByText(fingerprint, { exact: true }).waitFor();
        const approve = page.getByRole("button", { name: "Approve replacement key" });
        assert.equal(await approve.isDisabled(), true);
        await page.getByLabel("I verified this fingerprint", { exact: false }).check();
        await approve.click();
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        const saved = await page.evaluate(async () => (await (await fetch("/api/devices/fixture-ssh/credentials")).json()).credentials[0]);
        assert.equal(saved.scopeJson.sshHostKey, fingerprint);
        assert.equal(saved.status, "provided");
        assert.equal(attempts, 0);
        console.log("Passed explicit SSH key replacement without authentication");
      } finally { ssh.close(); }
      await page.getByRole("button", { name: "Add Credential", exact: true }).click();
      await page.locator("#cred-type").click();
      await page.getByRole("option", { name: "Telnet", exact: true }).click();
      assert.equal(await page.locator("#cred-transport").inputValue(), "disabled");
      await page.locator("#cred-transport").selectOption("plaintext");
      await page.locator("#cred-username").fill("legacy-fixture");
      await page.locator("#cred-password").fill(crypto.randomUUID());
      const save = page.getByRole("button", { name: "Save Credential", exact: true });
      assert.equal(await save.isDisabled(), true);
      await page.getByLabel("Allow this risk for 30 days", { exact: false }).check();
      await save.click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      const row = page.locator("li").filter({ hasText: "legacy-fixture" });
      await row.getByText(/approval deadline/).waitFor();
      await row.getByRole("button", { name: "Revoke approval" }).click();
      await row.getByText("Transport disabled").waitFor();
      const legacy = await page.evaluate(async () => (await (await fetch("/api/devices/fixture-ssh/credentials")).json()).credentials.find(c => c.protocol === "telnet"));
      assert.equal(legacy.scopeJson.transportMode, "disabled");
      assert.equal(legacy.scopeJson.legacyUntil, undefined);
      console.log("Passed legacy warning, approval and revocation without device traffic");
    }

    await page.goto(base + "/gateway");
    assert.equal(await page.locator("#discord-token").evaluate(input => input.form.method), "post");
    await page.locator("#discord-channel").fill("123456789012345678");
    const bot = crypto.randomUUID();
    await page.locator("#discord-token").fill(bot);
    const discordSaved = page.waitForResponse(r => r.url() === base + "/api/gateway/bindings" && r.request().method() === "POST");
    await page.getByRole("button", { name: "Save Discord destination" }).click();
    const created = await discordSaved;
    assert.equal(created.status(), 201);
    const result = await created.json();
    assert.equal(result.binding.kind, "discord");
    assert.equal(JSON.stringify(result).includes(bot), false);
    await page.getByText("Discord · outbound", { exact: true }).waitFor();
    await page.getByText(/No active background worker/).first().waitFor();
    let requested = false;
    await page.route("**/api/briefings", route => {
      if (route.request().method() !== "POST") return route.continue();
      assert.equal(route.request().postDataJSON().bindingId, result.binding.id);
      const queued = !requested;
      requested = true;
      return route.fulfill({ status: 202, json: { queued } });
    });
    const sendBriefing = page.getByRole("button", { name: "Send Briefing", exact: true });
    await sendBriefing.click();
    await page.getByText(/Briefing requested/).waitFor();
    await sendBriefing.click();
    await page.getByText(/No duplicate was queued/).waitFor();
    await sendBriefing.waitFor();
    await page.unroute("**/api/briefings");
    const originalViewport = page.viewportSize();
    const bindingsPanel = page.getByRole("heading", { name: "Bindings", exact: true }).locator("../..");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 720 });
      const contained = await bindingsPanel.evaluate(panel => {
        const bounds = panel.getBoundingClientRect();
        const actions = [...panel.querySelectorAll("button")];
        return actions.length > 0 && actions.every(button => {
          const rect = button.getBoundingClientRect();
          return rect.bottom <= bounds.bottom && rect.right <= bounds.right && rect.left >= bounds.left;
        });
      });
      assert.ok(contained, "Binding actions overflow their panel at " + width + "px");
    }
    await page.setViewportSize(originalViewport);
    assert.equal(await page.locator("#discord-token").inputValue(), "");
    await page.getByRole("button", { name: "Disable", exact: true }).click();
    await page.getByRole("button", { name: "Enable", exact: true }).waitFor();
    assert.equal(await page.evaluate(async id => (await fetch("/api/gateway/bindings/" + id, { method: "DELETE" })).status, result.binding.id), 200);
    console.log("Passed isolated Discord setup, secret masking, disable and removal");

    const token = crypto.randomUUID();
    await page.goto(base + "/settings");
    await page.getByRole("tab", { name: "System", exact: true }).click();
    const role = page.getByLabel("New token role");
    assert.equal(await role.inputValue(), "ReadOnly");
    await role.selectOption("Auditor");
    await page.getByPlaceholder("Enter new token (min 16 chars)").fill(crypto.randomUUID());
    const issued = page.waitForResponse(r => r.url() === base + "/api/settings/auth-token" && r.request().method() === "POST");
    await page.getByRole("button", { name: "Set token", exact: true }).click();
    const saved = await issued;
    assert.equal(saved.status(), 200);
    assert.equal((await saved.json()).apiTokenRole, "Auditor");
    assert.equal(await page.evaluate(() => sessionStorage.getItem("steward.apiToken")), null);
    console.log("Passed token role selector and Owner session preservation");
    const checks = await page.evaluate(async value => {
      const headers = { authorization: "Bearer " + value };
      const create = await fetch("/api/settings/auth-token", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: value }),
      });
      const me = await fetch("/api/auth/me", { headers }).then(r => r.json());
      const restricted = await fetch("/api/settings/auth-token", {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ token: null }),
      });
      const owner = await fetch("/api/auth/me").then(r => r.json());
      return [create.status, me.role, me.source, restricted.status, owner.role];
    }, token);
    assert.deepEqual(checks, [200, "ReadOnly", "token", 403, "Owner"]);
    await page.goto(base + "/access");
    await page.getByRole("button", { name: "Sign Out" }).click();
    await page.getByLabel("API token", { exact: true }).fill(token);
    await page.getByRole("button", { name: "Use token" }).click();
    await page.waitForURL(base + "/");
    await page.goto(base + "/access");
    await page.getByText(/Signed in as.*ReadOnly/).first().waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("steward.apiToken")), null);
    await page.getByRole("button", { name: "Sign Out" }).click();
    await page.getByRole("button", { name: "Use token" }).waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem("steward.apiToken")), null);
    assert.deepEqual(errors, []);
    console.log("Passed scoped API token, Owner cookie separation, browser sign-in and sign-out");
  } finally {
    await browser.close();
  }
}
smoke().catch(e => {
  console.error(e.message.slice(0, 300));
  process.exitCode = 1;
}).finally(() => { fake.close(); desktop.close(); proxy.close(); proxy.closeAllConnections(); });
JS
