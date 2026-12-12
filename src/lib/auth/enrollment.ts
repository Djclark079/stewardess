import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getDataDir } from "@/lib/state/db";

const codePath = () => path.join(getDataDir(), "setup-code");

export function ensureEnrollmentCode(): void {
  try {
    writeFileSync(codePath(), randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function verifyEnrollmentCode(code: string): boolean {
  try {
    const stored = readFileSync(codePath(), "utf8").trim();
    return /^[a-f0-9]{64}$/.test(stored) && /^[a-f0-9]{64}$/.test(code)
      && timingSafeEqual(Buffer.from(stored), Buffer.from(code));
  } catch {
    return false;
  }
}

export function removeEnrollmentCode(): void {
  try {
    unlinkSync(codePath());
  } catch {
    // The committed Owner record independently closes enrollment.
    console.warn("Owner created. Remove the stale setup-code file on the server.");
  }
}
