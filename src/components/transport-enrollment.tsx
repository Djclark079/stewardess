"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { defaultPort, managedTransport, type TransportMode } from "@/lib/credentials/transport";

export function TransportWarning({ scope }: { scope: Record<string, unknown> }) {
  if (typeof scope.legacyUntil !== "string") return null;
  return <p className="text-amber-700 dark:text-amber-400">
    Insecure {scope.transportMode === "plaintext" ? "non-TLS" : "unverified TLS"} on port {String(scope.transportPort)} ·
     approval deadline {new Date(scope.legacyUntil).toLocaleString()}
  </p>;
}

export function useTransportEnrollment(protocol: string) {
  const [mode, setMode] = useState<TransportMode>("verified");
  const [port, setPort] = useState("");
  const [approved, setApproved] = useState(false);
  const active = managedTransport(protocol);
  const legacy = mode === "plaintext" || mode === "unverified";
  const transportPort = port === "" ? defaultPort(protocol, mode) : Number(port);
  return {
    reset(next: string, scope?: Record<string, unknown>) {
      setMode((scope?.transportMode as TransportMode) ?? (next === "telnet" ? "disabled" : "verified"));
      setPort(typeof scope?.transportPort === "number" ? String(scope.transportPort) : "");
      setApproved(false);
    },
    invalid: active && ((legacy && !approved) || !Number.isInteger(transportPort) || transportPort < 1 || transportPort > 65535),
    scope: active ? { transportMode: mode, transportPort, acknowledgeInsecure: legacy && approved } : undefined,
    fields: active && <>
      <Label htmlFor="cred-transport">Connection security</Label>
      <select id="cred-transport" className="rounded-md border bg-background p-2 text-sm" value={mode}
        onChange={event => {
          setMode(event.target.value as TransportMode);
          setPort(event.target.value === "disabled" ? String(transportPort) : "");
          setApproved(false);
        }}>
        {protocol !== "telnet" && <option value="verified">Verify TLS certificate</option>}
        {protocol !== "telnet" && <option value="unverified">Legacy TLS without certificate verification</option>}
        <option value="plaintext">Legacy connection without TLS</option>
        <option value="disabled">Disable access</option>
      </select>
      <Label htmlFor="cred-transport-port">Device port</Label>
      <Input id="cred-transport-port" type="number" min={1} max={65535} value={port} placeholder={String(defaultPort(protocol, mode))}
        onChange={event => { setPort(event.target.value); setApproved(false); }} />
      {legacy && <div className="rounded-md border border-amber-500 p-3 text-sm">
        <p role="alert" className="mb-2 font-medium">Insecure connection. {mode === "plaintext"
          ? "Without TLS, others on the network may read or change traffic and capture credentials."
          : "Without certificate verification, an impostor could receive the saved password."}</p>
        <p className="mb-2">Use only on an isolated network with a dedicated low-privilege account.</p>
        <label><input type="checkbox" checked={approved} onChange={event => setApproved(event.target.checked)} /> Allow this risk for 30 days on this device and port.</label>
      </div>}
    </>,
  };
}
