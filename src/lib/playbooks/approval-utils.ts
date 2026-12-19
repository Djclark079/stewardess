import type { PlaybookRun } from "@/lib/state/types";

export function approvalWithinDeadline(run: PlaybookRun, nowMs = Date.now()): boolean {
  return Date.parse(run.expiresAt ?? "") > nowMs;
}

export const isPlaybookApprovalExpired = (run: PlaybookRun, nowMs = Date.now()): boolean =>
  run.status === "pending_approval" && !approvalWithinDeadline(run, nowMs);

export const filterActivePlaybookApprovals = (
  runs: PlaybookRun[],
  nowMs: number = Date.now(),
): PlaybookRun[] => runs.filter((run) =>
  run.status === "pending_approval" && !isPlaybookApprovalExpired(run, nowMs)
);
