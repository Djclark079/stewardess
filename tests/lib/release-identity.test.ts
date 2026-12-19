import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(file, "utf8");

it("keeps package, image and attribution consistent without relocating existing state", () => {
  const manifest = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  expect(manifest.name).toBe("stewardess");
  for (const root of [lock, lock.packages[""]]) {
    expect(root.name).toBe(manifest.name);
    expect(root.version).toBe(manifest.version);
  }
  expect(read("LICENSE")).toContain("Copyright (c) 2026 Steward Contributors");
  expect(read("Dockerfile")).toContain("COPY LICENSE /usr/share/doc/stewardess/LICENSE");
  expect(read(".dockerignore").split("\n")).not.toContain("LICENSE");
  const compose = read("docker-compose.yml");
  expect(compose).toContain("image: stewardess:local");
  expect(compose).toContain("steward_state:/app/.steward");
  expect(compose).toContain("/etc/steward/vault-key");
});

it("deploys a pinned AMD64 review baseline with the existing state and key layout", () => {
  const compose = read("compose.review.yml");
  expect(compose).toMatch(/image: ghcr\.io\/djclark079\/stewardess@sha256:[a-f0-9]{64}\n/);
  expect(compose).toContain("platform: linux/amd64");
  expect(compose).toContain("127.0.0.1:3010:3000");
  expect(compose).toContain("steward_state:/app/.steward");
  expect(compose).toContain("/etc/steward/vault-key");
  expect(compose).toContain("cap_drop: [ALL]");
  expect(compose).not.toMatch(/build:|privileged:|environment:|\/backups|3011/);
});

it("compiles with network access disabled after dependency installation on AMD64", () => {
  const docker = read("Dockerfile");
  expect(docker).toContain('test "$(dpkg --print-architecture)" = amd64');
  const build = docker.split(" AS builder\n")[1].split("\nFROM ")[0];
  expect(build).toContain("COPY --from=deps /app/node_modules");
  expect(build.replaceAll("\\\n", " ")).toMatch(/^RUN --network=none .*npm run build/m);
  expect(build).not.toMatch(/npm (ci|install)|apt-get|curl |wget /);
});
