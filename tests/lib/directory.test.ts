import { expect, it, vi } from "vitest";
import { authenticateViaLdap, testLdapConnection } from "@/lib/auth/ldap";
import type { AuthSettings } from "@/lib/state/types";

const client = vi.hoisted(() => ({
  bind: vi.fn(), search: vi.fn(), unbind: vi.fn(async () => {}), open: vi.fn(),
}));
vi.mock("ldapts", () => ({ Client: class {
  constructor(options: object) { client.open(options); return client; }
} }));
const directory: AuthSettings["ldap"] = {
  enabled: true, url: "ldaps://directory.invalid", baseDn: "dc=example", bindDn: "",
  userFilter: "(uid={{username}})", uidAttribute: "uid", bindPasswordConfigured: false,
  defaultRole: "ReadOnly", autoProvision: false,
};
it.each(["ldap://example.invalid", "ldaps://user@directory.invalid", "https://directory.invalid"])(
  "refuses invalid directory transport %s before opening the client", async url => {
    await expect(authenticateViaLdap({ ...directory, url }, "sample", "fixture")).rejects.toThrow();
    expect((await testLdapConnection({ ...directory, url })).ok).toBe(false);
    expect(client.open).not.toHaveBeenCalled();
  });
it("requires exactly one entry before binding and preserves literal substitutions", async () => {
  client.search.mockResolvedValueOnce({ searchEntries: [{ dn: "one" }, { dn: "two" }] });
  await expect(authenticateViaLdap(directory, "sample$&", "fixture")).rejects.toThrow(/one matching/);
  expect(client.search.mock.calls[0][1].filter).toBe("(uid=sample$&)");
  expect(client.bind).not.toHaveBeenCalled();
  expect(client.unbind).toHaveBeenCalledOnce();
});
it("checks anonymous connectivity with a base search and masks server errors", async () => {
  client.search.mockRejectedValueOnce(new Error("private-fixture"));
  const result = await testLdapConnection(directory);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain("private-fixture");
  expect(client.open.mock.calls[0][0].tlsOptions.rejectUnauthorized).toBe(true);
  expect(client.search.mock.calls[0][1].scope).toBe("base");
});
