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
  rm -f "$work/test-key"
  rmdir "$work"
}
trap cleanup EXIT
openssl rand -hex 32 > "$work/test-key"
# The directory is private. Only this ephemeral key is mounted into the fixture.
chmod 0444 "$work/test-key"
id=$(docker run --pull never --rm -d --network none --cap-drop ALL \
  --tmpfs /app/.steward:uid=1001,gid=1001,mode=0700 \
  -v "$work/test-key:/run/secrets/steward_vault_key:ro" "$image")
docker exec -i "$id" node <<'JS'
const { chromium } = require("playwright");
const fs = require("node:fs");
const http = require("node:http");
const assert = require("node:assert/strict");
const key = crypto.randomUUID();
const base = "http://steward.test:3000";
let sawStream = false;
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
  // Exercise a real insecure context. Neither the browser nor the app can reach an external network.
  const browser = await chromium.launch({ headless: true, args: [
    "--host-resolver-rules=MAP steward.test 127.0.0.1", "--no-proxy-server",
  ] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.name));
    page.on("response", r => {
      if (r.status() === 401 && r.url() === base + "/api/chat/sessions") errors.push("Unauthorized chat fetch");
    });
    await page.goto(base + "/access?next=/settings");
    await page.locator("#setup-code").waitFor();
    assert.equal(await page.evaluate(() => window.isSecureContext || !!crypto.randomUUID), false);
    const inputs = page.locator("input");
    await inputs.nth(0).fill("testowner");
    await inputs.nth(1).fill("Test Owner");
    await inputs.nth(2).fill(crypto.randomUUID());
    await page.locator("#setup-code").fill(fs.readFileSync("/app/.steward/setup-code", "utf8").trim());
    await page.getByRole("button", { name: "Create Owner" }).click();
    await page.waitForURL(base + "/settings");
    await page.getByRole("combobox").first().click();
    await page.getByRole("option", { name: /Custom/ }).click();
    await page.locator("#provider-url").fill("http://127.0.0.1:" + fake.address().port + "/v1");
    await page.locator("#provider-key").fill(key);
    await page.getByTitle("Test connection and load models").click();
    await page.locator("#provider-model").getByText("test-alias").waitFor();
    await page.getByLabel("Temperature").selectOption("omit");
    await page.getByRole("button", { name: "Save", exact: true }).first().click();
    await page.getByText("Configuration saved.").waitFor();
    await page.goto(base + "/chat");
    await page.getByPlaceholder("Ask Steward anything about your environment...").fill("Please say hello");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.getByText("Synthetic reply confirmed", { exact: true }).first().waitFor();
    assert.ok(sawStream && !rejectedParameter);
    assert.deepEqual(errors, []);
    console.log("Passed enrollment, provider draft, saved key and HTTP chat streaming");
  } finally {
    await browser.close();
  }
}
smoke().catch(e => {
  console.error(e.message.slice(0, 300));
  process.exitCode = 1;
}).finally(() => fake.close());
JS
