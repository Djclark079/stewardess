import { createServer, request } from "node:http";
import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import { chmodSync, unlinkSync } from "node:fs";

const socketPath = "/run/steward-capture/worker.sock";
const limit = 8 * 1024 * 1024;
type Capture = { name: string; durationSec: number; maxPackets: number };

const TSHARK_FIELDS = [
  "ip.src",
  "ip.dst",
  "_ws.col.Protocol",
  "dns.qry.name",
  "dns.resp.name",
  "tls.handshake.extensions_server_name",
  "http.host",
  "dhcp.option.hostname",
];

export const captureArgs = ({ name, durationSec, maxPackets }: Capture): string[] => {
  const fieldArgs = TSHARK_FIELDS.flatMap(field => ["-e", field]);
  return [
    "-i", name, "-l",
    "-n",
    "-Q",
    "-a", `duration:${durationSec}`,
    "-c", String(maxPackets),
    "-T", "fields",
    ...fieldArgs,
    "-E", "separator=\t",
    "-E", "header=n",
    "-E", "quote=n",
  ];
};

export function validCapture(job: Capture, interfaces = networkInterfaces()) {
  return !!job && typeof job.name === "string" && /^[a-zA-Z0-9_][\w.:-]{0,14}$/.test(job.name)
    && job.name !== "any" && !/^\d+$/.test(job.name)
    && Object.hasOwn(interfaces, job.name)
    && interfaces[job.name]?.some(addr => addr.family === "IPv4" && !addr.internal)
    && Number.isInteger(job.durationSec) && job.durationSec >= 1 && job.durationSec <= 60
    && Number.isInteger(job.maxPackets) && job.maxPackets >= 100 && job.maxPackets <= 50_000;
}

export function requestCapture(job: Capture, signal: AbortSignal, path = socketPath) {
  return new Promise<string | null>((resolve) => {
    const req = request({ socketPath: path, path: "/", method: "POST", signal, agent: false }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", () => resolve(null));
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) res.destroy();
        else chunks.push(chunk);
      });
      res.on("end", () => resolve(res.complete && res.statusCode === 200 && size <= limit
        ? Buffer.concat(chunks).toString() : null));
      res.on("close", () => resolve(null));
    });
    req.on("error", () => resolve(null));
    req.end(JSON.stringify(job));
  });
}

function run(job: Capture, signal: AbortSignal) {
  return new Promise<string | null>(resolve => {
    execFile("/usr/bin/tshark", captureArgs(job), {
      signal, timeout: (job.durationSec + 3) * 1000, killSignal: "SIGKILL",
      maxBuffer: limit, cwd: "/tmp", encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: "/tmp", NODE_ENV: "production" },
    }, (error, stdout) => resolve(error ? null : stdout));
  });
}

// A single Unix socket is shared with the app. There is no HTTP listener on TCP.
export function captureServer(collect = run, interfaces = networkInterfaces) {
  let busy = false;
  const server = createServer({ maxHeaderSize: 1024, requestTimeout: 3000 }, async (req, res) => {
    if (busy || req.method !== "POST" || req.url !== "/" || !(Number(req.headers["content-length"]) <= 256)) {
      res.writeHead(400).end();
      return;
    }
    busy = true;
    const stop = new AbortController();
    res.on("close", () => stop.abort());
    try {
      req.setTimeout(3000, () => req.destroy());
      let body = "";
      for await (const chunk of req) body += chunk;
      req.setTimeout(0);
      const job = JSON.parse(body);
      if (!validCapture(job, interfaces()) || stop.signal.aborted) {
        res.writeHead(400).end();
        return;
      }
      const result = await collect(job, stop.signal);
      if (result === null) res.writeHead(503).end();
      else res.end(result);
    } catch {
      res.writeHead(400).end();
    } finally {
      busy = false;
    }
  });
  server.maxConnections = 4;
  return server;
}

export function serve() {
  process.umask(0o077);
  try { unlinkSync(socketPath); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  captureServer().listen(socketPath, () => chmodSync(socketPath, 0o600));
}
