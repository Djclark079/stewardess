import { createHash } from "node:crypto";
import { maskSecrets } from "@/lib/llm/prompt-firewall";
import { vault } from "@/lib/security/vault";

export const discordTarget = (value: string) => /^[1-9]\d{16,19}$/.test(value) && BigInt(value) <= BigInt("18446744073709551615");
export const discordToken = (value?: string) => !!value && /^[A-Za-z0-9._-]{24,256}$/.test(value);

// One message per delivery. Never let device names or provider output ping members.
export async function sendDiscord(target: string, tokenRef: string | undefined, text: string,
  recheck: () => void, deliveryId?: string) {
  if (!discordTarget(target) || !tokenRef) throw Error("Discord destination is missing or invalid");
  const token = await vault.getSecret(tokenRef);
  if (!token || !discordToken(token)) throw Error("Discord bot token unavailable");
  const safe = maskSecrets(text.replaceAll(token, "[redacted]")).replace(/https?:\/\/[^\s]+/gi, "[link removed]").trim();
  if (!safe) throw Error("Empty Discord message");
  const content = safe.length <= 2000 ? safe : safe.slice(0, 1940).replace(/[\uD800-\uDBFF]$/, "") + "\n… See Stewardess for the full report.";
  const nonce = deliveryId && createHash("sha256").update(deliveryId).digest("hex").slice(0, 24);
  recheck();
  const response = await fetch("https://discord.com/api/v10/channels/" + target + "/messages", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { Authorization: "Bot " + token, "Content-Type": "application/json",
      "User-Agent": "DiscordBot (https://github.com/Djclark079/stewardess, 1.0)" },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] }, flags: 4,
      ...(nonce ? { nonce, enforce_nonce: true } : {}) }),
  }).catch(() => { throw Error("Discord connection failed"); });
  await response.body?.cancel().catch(() => undefined);
  if (response.status !== 200) throw Error("Discord delivery failed (HTTP " + response.status + ")");
}
