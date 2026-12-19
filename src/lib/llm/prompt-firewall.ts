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
    .replace(/((?:api[_-]?key|password|passphrase|token|secret|bind[_-]?password|community|signature)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s&,;]+)/ig, "$1[REDACTED]")
    .replace(/(\bbearer\s+)\S+/ig, "$1[REDACTED]");
}

export function redactPreview(key: string, value: unknown): unknown {
  if (/(?:api[_-]?key|password|passphrase|token|secret|bind[_-]?password|community|signature|authorization|cookie|private[_-]?key|screenshotBase64)$/i.test(key)) {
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
