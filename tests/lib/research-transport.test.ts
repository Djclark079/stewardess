import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
import { publicResearchAddress, researchDestination, researchRequest } from "@/lib/assistant/research-transport";

const mock = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mock.lookup }));
vi.mock("node:https", () => ({ request: mock.request }));

const get = () => researchRequest("https://fixture.example/page", {
  method: "GET", signal: AbortSignal.timeout(2000), headers: {},
});

beforeEach(() => {
  vi.resetAllMocks();
  mock.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
});

it("only accepts named HTTPS destinations and global answers", () => {
  for (const raw of ["http://example.com", "https://127.1", "https://router.local", "https://example.com:8080",
    "https://user:secret@example.com", "https://[::1]", "https://host.localhost."]) {
    expect(researchDestination(new URL(raw))).toBe(false);
  }
  for (const ip of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "::ffff:127.0.0.1",
    "2001:db8::1", "2002::1", "fe80::1", "ff02::1", "fc00::1", "192.0.2.5", "224.0.0.1"]) {
    expect(publicResearchAddress(ip)).toBe(false);
  }
  expect(publicResearchAddress("2606:4700:4700::1111")).toBe(true);
});

it.each([true, false])("checks all answers on every connection without redirects (all=%s)", async all => {
  const connected = vi.fn();
  mock.request.mockImplementation((url, options, callback) => {
    expect(options).toMatchObject({ agent: false, rejectUnauthorized: true });
    const req = Object.assign(new EventEmitter(), { end: () => {
      options.lookup(url.hostname, { all }, (err: Error | null, address: string) => {
        if (err) return req.emit("error", err);
        connected(address);
        callback(Object.assign(new EventEmitter(), {
          statusCode: 302, headers: { location: "https://other.example" }, destroy: vi.fn(),
        }));
      });
    } });
    return req;
  });
  expect(await get()).toMatchObject({ status: 302, ok: false, text: "" });
  mock.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }, { address: "::1", family: 6 }]);
  await expect(get()).rejects.toThrow("Research request failed");
  expect(connected.mock.calls).toEqual([[all ? [{ address: "8.8.8.8", family: 4 }] : "8.8.8.8"]]);
  expect(mock.lookup).toHaveBeenCalledTimes(2);
});

it.each([200, 401, 503])("limits response data and discards provider error content for status %i", async statusCode => {
  mock.request.mockImplementation((_url, _options, callback) => Object.assign(new EventEmitter(), { end: () => {
    const body = Object.assign(new EventEmitter(), { statusCode, headers: {}, destroy: vi.fn() });
    callback(body);
    body.emit("data", Buffer.from("private-sentinel"));
    body.emit("data", Buffer.alloc(1_048_576));
    body.emit("end");
  } }));
  if (statusCode === 200) await expect(get()).rejects.toThrow("too large");
  else expect(await get()).toEqual({ status: statusCode, ok: false, contentType: "", text: "" });
});
