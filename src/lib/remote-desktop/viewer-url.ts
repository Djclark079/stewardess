// Resolve from the actual browser origin. A forwarded host or arbitrary URL
// from a bootstrap response must never choose the recipient of a bridge token.
export function viewerSocketUrl(origin: string, path: string) {
  const url = new URL(origin);
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin) throw Error("Invalid viewer origin");
  const secure = url.protocol === "https:";
  const port = Number(url.port || (secure ? 443 : 80));
  if (path === "/steward-viewer/" && secure) {
    url.pathname = path;
  } else if (path === "" && port < 65535) {
    url.port = String(port + 1);
  } else {
    throw Error("Unsupported viewer route. Check HTTPS and proxy settings.");
  }
  url.protocol = secure ? "wss:" : "ws:";
  return url.toString();
}
