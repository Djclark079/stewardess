import { vault } from "@/lib/security/vault";

export type VaultGateResult =
  | { ok: true }
  | { ok: false; error: string };

export async function ensureVaultReadyForProviders(): Promise<VaultGateResult> {
  if (vault.isUnlocked()) {
    return { ok: true };
  }

  const unlocked = await vault.ensureUnlocked();
  if (unlocked) {
    return { ok: true };
  }

  return {
    ok: false,
    error:
      "Vault locked. Check the original vault files and wrapping key. See the operator guide for recovery.",
  };
}
