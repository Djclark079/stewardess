"use client";

import { useState } from "react";
import { withClientApiToken } from "@/lib/auth/client-token";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Review = { previous: string; replacement: string; updatedAt: string; origin: string };

function KeyReview({ endpoint, saved, onApproved }: {
  endpoint: string; saved: string; onApproved: () => void;
}) {
  const [review, setReview] = useState<Review>();
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(approve: boolean) {
    if (busy || (approve && (!verified || !review))) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(endpoint, withClientApiToken({
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(approve && review ? {
          action: "approve-ssh-key", previous: review.previous, replacement: review.replacement, updatedAt: review.updatedAt,
        } : { action: "check-ssh-key" }),
      }));
      const data = await res.json();
      if (!res.ok) throw Error(data.error || "Key check failed");
      if (approve && data.approved) return onApproved();
      if (data.previous !== saved) throw Error("Enrollment changed. Reopen Credentials.");
      setReview(data);
    } catch (err) {
      setReview(undefined);
      setError(err instanceof Error ? err.message : "Key check failed");
    } finally {
      setVerified(false);
      setBusy(false);
    }
  }
  return <div className="grid min-w-0 gap-2 text-sm">
    <p>Saved host fingerprint</p>
    <code className="break-all">{saved}</code>
    <Button type="button" variant="outline" disabled={busy} onClick={() => void submit(false)}>
      {busy ? "Checking…" : "Check server key"}
    </Button>
    {error && <p role="alert">{error}</p>}
    {review && (review.previous === review.replacement
      ? <p role="status">The server key matches the saved fingerprint.</p>
      : <>
        <p>New fingerprint from {review.origin}</p>
        <code className="break-all">{review.replacement}</code>
        <p>Only approve a replacement you expected. This lets the new host receive the saved password on the next authorized connection.</p>
        <label><input type="checkbox" checked={verified} onChange={event => setVerified(event.target.checked)} /> I verified this fingerprint through the device console.</label>
        <Button type="button" disabled={busy || !verified} onClick={() => void submit(true)}>Approve replacement key</Button>
      </>)}
  </div>;
}

export function useSshEnrollment(protocol: string, username: string, deviceId: string, credentialId: string | null, onApproved: () => void) {
  const [saved, setSaved] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const [port, setPort] = useState("22");
  const active = protocol === "ssh" || protocol === "powershell-ssh";
  const sshPort = Number(port);
  const sshHostKey = fingerprint.trim();
  return {
    reset(scope?: Record<string, unknown>) {
      setSaved(typeof scope?.sshHostKey === "string" ? scope.sshHostKey : "");
      setFingerprint(typeof scope?.sshHostKey === "string" ? scope.sshHostKey : "");
      setPort(typeof scope?.sshPort === "number" ? String(scope.sshPort) : "22");
    },
    scope: active ? { sshHostKey, sshPort } : undefined,
    invalid: active && (!username.trim() || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(sshHostKey)
      || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535),
    fields: active && <>
      <Label htmlFor="cred-ssh-port">SSH port</Label>
      <Input id="cred-ssh-port" type="number" min={1} max={65535} value={port} onChange={event => setPort(event.target.value)} />
      {saved && credentialId
        ? <KeyReview key={credentialId} saved={saved} endpoint={`/api/devices/${deviceId}/credentials/${credentialId}`} onApproved={onApproved} />
        : <>
      <Label htmlFor="cred-ssh-key">Verified host fingerprint</Label>
      <Input id="cred-ssh-key" placeholder="SHA256:…" value={fingerprint} onChange={event => setFingerprint(event.target.value)} />
      <p className="text-sm text-muted-foreground">
        Verify the server’s host key through its console first. Enter the password to enroll this host.
      </p>
        </>}
    </>,
  };
}
