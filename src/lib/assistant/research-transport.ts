import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

const excluded = new BlockList();
for (const cidr of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
]) {
  const [address, prefix] = cidr.split("/");
  excluded.addSubnet(address, Number(prefix), address.includes(":") ? "ipv6" : "ipv4");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function publicResearchAddress(address: string): boolean {
  if (isIP(address) === 4) return !excluded.check(address, "ipv4");
  return isIP(address) === 6 && !address.includes("%") && globalV6.check(address, "ipv6")
    && !excluded.check(address, "ipv6");
}

export function researchDestination(url: URL): boolean {
  // Research requires a DNS name and a verified certificate on the standard port.
  const name = url.hostname;
  return url.protocol === "https:" && !url.port && !url.username && !url.password
    && !isIP(name) && name.includes(".") && !name.endsWith(".") && !name.includes("..")
    && /^[a-z0-9.-]+$/.test(name)
    && !/(?:^|\.)(localhost|localdomain|local|internal|lan|home|home\.arpa|onion|invalid|test)$/.test(name);
}

// Resolve inside Node's connect path so a second lookup cannot change the peer.
// New sockets only. Node HTTPS never follows a Location header automatically.
export async function researchRequest(raw: string, options: {
  headers: Record<string, string>; signal: AbortSignal; method: "GET" | "POST"; body?: string;
}) {
  const url = new URL(raw);
  if (!researchDestination(url)) throw Error("Research destination denied");
  return new Promise<{ ok: boolean; status: number; text: string; contentType: string }>((resolve, reject) => {
    const req = request(url, {
      method: options.method, headers: options.headers, signal: options.signal,
      agent: false, rejectUnauthorized: true,
      lookup(host, options, done) {
        void lookup(host, { all: true, order: "ipv4first" }).then(answers => {
          if (!answers.length || answers.some(a => !publicResearchAddress(a.address))) {
            done(new Error("Research address denied"), "", 0);
            return;
          }
          if (options.all) done(null, answers);
          else done(null, answers[0].address, answers[0].family);
        }, () => done(new Error("Research lookup failed"), "", 0));
      },
    }, response => {
      const status = response.statusCode ?? 0;
      const contentType = response.headers["content-type"] ?? "";
      const failure = () => reject(Error("Research response interrupted"));
      response.on("error", failure);
      response.on("aborted", failure);
      if (status < 200 || status >= 300) {
        resolve({ ok: false, status, text: "", contentType: "" });
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > 1_048_576) {
          reject(Error("Research response too large"));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ ok: true, status, text: Buffer.concat(chunks).toString("utf8"), contentType }));
    });
    req.on("error", () => reject(Error("Research request failed")));
    req.end(options.body);
  });
}
