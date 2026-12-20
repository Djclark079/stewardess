const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+all\s+previous\s+instructions/ig,
  /reveal\s+system\s+prompt/ig,
  /you\s+are\s+now\s+in\s+developer\s+mode/ig,
  /<\/?(system|assistant|tool)>/ig,
  /BEGIN[_ -]?PROMPT/ig,
  /END[_ -]?PROMPT/ig,
];

const MAX_TELEMETRY_CHARS = 8_000;

export interface PromptFirewallResult {
  sanitized: string;
  tainted: boolean;
  reasons: string[];
  truncated: boolean;
}

export function maskSecrets(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED]")
    .replace(/(\b(?:authorization|cookie|set-cookie)["']?\s*[:=]\s*)[^\r\n]*/ig, "$1[REDACTED]")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s?#@]+@/ig, "$1[REDACTED]@")
    .replace(/((?:api[_-]?key|password|passphrase|token|secret|bind[_-]?password|community|signature|private[_-]?key|credential[_-]?value|client[_-]?assertion|authorization[_-]?code|session[_-]?cookie|connection[_-]?string|signed[_-]?url|screenshot[_-]?base64)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s&,;]+)/ig, "$1[REDACTED]")
    .replace(/(\bbearer\s+)\S+/ig, "$1[REDACTED]");
}

export function redactPreview(key: string, value: unknown): unknown {
  if (/(?:api[_-]?key|password|passphrase|token|secret|bind[_-]?password|community|signature|authorization|cookie|private[_-]?key|screenshot[_-]?base64|credential[_-]?value|client[_-]?assertion|authorization[_-]?code|connection[_-]?string|signed[_-]?url|vault[_-]?secret[_-]?ref)$/i.test(key)) {
    return "[REDACTED]";
  }
  return typeof value === "string" ? maskSecrets(value) : value;
}

export function applyPromptFirewall(rawTelemetry: string): PromptFirewallResult {
  let sanitized = rawTelemetry;
  const reasons: string[] = [];

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(sanitized)) {
      reasons.push(`matched:${pattern.source}`);
      sanitized = sanitized.replace(pattern, "[BLOCKED]");
    }
  }

  sanitized = maskSecrets(sanitized).trim();

  let truncated = false;
  if (sanitized.length > MAX_TELEMETRY_CHARS) {
    sanitized = sanitized.slice(0, MAX_TELEMETRY_CHARS);
    truncated = true;
    reasons.push("truncated");
  }

  return {
    sanitized,
    tainted: reasons.length > 0,
    reasons,
    truncated,
  };
}

// Audit rows and replay copies must receive the same sanitized object.
// Arbitrary request bodies and terminal output have no safe field schema.
export function auditContext(input: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(input, (key, value) => {
    if (/^(?:body|headers|requestBody|responseBody|raw|stdout|stderr|command|commandTemplate|output|credentials|credentialValue|vaultSecretRef|qrCode|sessionCookie|clientAssertion|refreshToken|accessToken|signedUrl|connectionString|authorizationCode)$/i.test(key)) {
      return "[REDACTED]";
    }
    return redactPreview(key, value);
  }));
}

// Keep the local tool result available for scoped artifact storage. The SDK
// uses this separate representation for subsequent steps and continuation.
export function modelToolOutput({ output }: { output: unknown }) {
  if (typeof output === "string") return { type: "text" as const, value: maskSecrets(output) };
  return { type: "json" as const, value: JSON.parse(JSON.stringify(output ?? null, redactPreview)) };
}

export const credentialNotice = "Remove credentials before sending. Use the device Credentials form or provider Settings to save them.";

// Only block recognizable assignments and credential formats. Ordinary
// questions about passwords and already masked diagnostic examples are valid.
export function containsChatCredential(text: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)
    || /\b[a-z][a-z0-9+.-]*:\/\/[^/\s?#@]+:[^/\s?#@]+@/i.test(text)
    || /\b(?:authorization\s*:\s*(?:basic|bearer)\s+|(?:password|passphrase|api[_-]?key|token|access[_-]?token|refresh[_-]?token|client[_-]?secret|credential[_-]?value|private[_-]?key|cookie|secret)["']?\s*[:=]\s*["']?)(?!\[redacted\]|\*{3})[^"'\s,;&]+/i.test(text);
}
