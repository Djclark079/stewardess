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
