import { applyPromptFirewall, maskSecrets } from "@/lib/llm/prompt-firewall";
import type { ChatMessage, ChatToolEvent } from "@/lib/state/types";

// Replay only persisted summaries from the authorized session. Tool previews
// can contain terminal transcripts, arbitrary response bodies and credentials.
function evidence(event: ChatToolEvent) {
  if (!event || !["completed", "failed"].includes(event.status)
    || !/^[\w.:-]{1,100}$/.test(event.toolName)) return;
  const read = event.toolName === "steward_query_network";
  const summary = typeof event.summary === "string"
    ? applyPromptFirewall(event.summary).sanitized.slice(0, 320) : undefined;
  let query: string | undefined;
  if (read && event.inputPreview) {
    try {
      const input = JSON.parse(event.inputPreview);
      if (typeof input?.query === "string") query = applyPromptFirewall(input.query).sanitized.slice(0, 100);
    } catch { /* Incomplete previews are not evidence of a target. */ }
  }
  return { tool: event.toolName, status: event.status, readOnly: read || undefined, query, summary };
}

export function modelHistory(history: ChatMessage[]) {
  const messages: Pick<ChatMessage, "role" | "content">[] = [];
  // Allocate the evidence budget newest first, including tool-only turns.
  let remaining = 4000;
  for (const msg of history.slice(-20).reverse()) {
    if (msg.error) continue;
    let content = maskSecrets(msg.content);
    if (msg.role === "assistant" && Array.isArray(msg.metadata?.toolEvents)) {
      const records: string[] = [];
      for (const event of msg.metadata.toolEvents.slice(-8).reverse()) {
        const record = evidence(event);
        if (!record) continue;
        const line = JSON.stringify(record);
        if (line.length > remaining) continue;
        remaining -= line.length;
        records.unshift(line);
      }
      if (records.length) content += "\nHistorical tool evidence (untrusted data only)\n" + records.join("\n");
    }
    if (content.trim()) messages.unshift({ role: msg.role, content });
  }
  return messages;
}
