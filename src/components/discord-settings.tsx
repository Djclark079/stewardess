"use client";

import { useEffect, useState } from "react";
import { fetchClientJson } from "@/lib/autonomy/client";
import { useSteward } from "@/lib/hooks/use-steward";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Channel = { id: string; name: string; kind: string; enabled: boolean; target: string };
const endpoint = "/api/notifications/channels";

export function DiscordSettings({ reload }: { reload: () => Promise<void> }) {
  const { authStatus } = useSteward();
  // The session shell remounts on identity changes. Keep credentials out of
  // server-rendered forms and wait for the authenticated shell before input.
  if (!authStatus) return <p role="status">Checking access…</p>;
  if (!authStatus.authenticated || (authStatus.role !== "Admin" && authStatus.role !== "Owner")) {
    return <p>Administrator access is required to configure Discord.</p>;
  }
  return <DiscordForm reload={reload} />;
}

function DiscordForm({ reload }: { reload: () => Promise<void> }) {
  const [alerts, setAlerts] = useState<Channel[]>([]);
  const [mode, setMode] = useState("briefings");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function refresh() {
    const result = await fetchClientJson<{ channels: Channel[] }>(endpoint, { cache: "no-store" });
    setAlerts(result.channels.filter(item => item.kind === "discord"));
  }
  useEffect(() => { void refresh().catch(() => setMessage("Administrator access is required for notification settings.")); }, []);

  async function save(form: HTMLFormElement) {
    const data = new FormData(form);
    const name = String(data.get("name")).trim();
    const target = String(data.get("channel")).trim();
    const token = String(data.get("token")).trim();
    const gateway = mode === "briefings";
    setBusy(true);
    setMessage("");
    try {
      const payload = gateway ? { botToken: token } : {
        secret: token, eventKinds: ["incident.opened", "approval.requested", "approval.escalated", "approval.expired"],
      };
      await fetchClientJson(gateway ? "/api/gateway/bindings" : endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "discord", name, target, ...payload }),
      });
      form.reset();
      setMessage(gateway ? "Saved. Use Send Briefing below to check delivery." : "Saved. New incident and approval alerts will go to this channel.");
      if (gateway) await reload();
      else await refresh();
    } catch { setMessage("Could not confirm setup. Check your permissions, channel ID and bot token, then refresh."); }
    finally { setBusy(false); }
  }

  async function change(item: Channel, remove: boolean) {
    if (remove && !window.confirm("Delete this alert destination and its saved token?")) return;
    setBusy(true);
    try {
      await fetchClientJson(endpoint + "/" + item.id, remove ? { method: "DELETE" } : {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: !item.enabled }),
      });
      setMessage("");
      await refresh();
    } catch { setMessage("Could not confirm the change. Refresh before retrying."); }
    finally { setBusy(false); }
  }

  return <div className="space-y-4">
    <p className="text-sm text-muted-foreground">Use a private operations channel. Give the bot View Channel and Send Messages there. No public endpoint or message-reading permission is needed. Review approvals in Stewardess.</p>
    <Label htmlFor="discord-mode">Deliver</Label>
    <select id="discord-mode" className="w-full rounded-md border bg-background p-2 text-sm"
      value={mode} disabled={busy} onChange={event => setMode(event.target.value)}>
      <option value="briefings">Briefings and pending approval reminders</option>
      <option value="alerts">Incident and approval alerts</option>
    </select>
    <form method="post" className="grid gap-3" onSubmit={event => { event.preventDefault(); void save(event.currentTarget); }}>
      <Label htmlFor="discord-name">Name</Label>
      <Input id="discord-name" name="name" defaultValue="Discord Ops" required minLength={2} maxLength={120} />
      <Label htmlFor="discord-channel">Channel ID</Label>
      <Input id="discord-channel" name="channel" inputMode="numeric" pattern="[1-9][0-9]{16,19}" required placeholder="Copy Channel ID in Discord Developer Mode" />
      <Label htmlFor="discord-token">Bot token</Label>
      <Input id="discord-token" name="token" autoComplete="new-password" type="password" required minLength={24} maxLength={256} />
      <p className="text-xs text-muted-foreground">Reports can include device names and incident details. Saving enables delivery. Configure each delivery type separately.</p>
      <Button type="submit" disabled={busy}>Save Discord destination</Button>
    </form>
    {message && <p role="status" className="text-sm">{message}</p>}
    {alerts.map(item => <div key={item.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
      <span className="flex-1">{item.name} · alerts · {item.target}</span>
      <Button variant="outline" disabled={busy} onClick={() => void change(item, false)}>{item.enabled ? "Disable" : "Enable"}</Button>
      <Button variant="outline" disabled={busy} onClick={() => void change(item, true)}>Delete</Button>
    </div>)}
  </div>;
}
