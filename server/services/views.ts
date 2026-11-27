import type { AttRow } from "../excel/book.js";
import { dayOf } from "../excel/book.js";

export type Outcome = "APPROVED" | "NOT_APPROVED" | "NOT_FOUND" | "ALREADY_REGISTERED";
export type ScanMethod = "SCANNER" | "MANUAL" | "UNKNOWN";

export const methodLabel = (m?: string) => (m === "SCANNER" ? "Scanner" : m === "MANUAL" ? "Manual ID Entry" : "Unknown");
export const methodFromLabel = (l: string): ScanMethod => (l === "Scanner" ? "SCANNER" : l === "Manual ID Entry" ? "MANUAL" : "UNKNOWN");

export const REJECTION_LABEL = { NO_CHECK_IN: "No Check-In", TERMINATED: "Terminated", NOT_FOUND: "Not Found", ALREADY: "Already Registered" } as const;

export function outcomeOf(r: AttRow): Outcome {
  if (r.kind !== "rejected") return "APPROVED";
  const x = r.rejectionReason;
  return x === REJECTION_LABEL.NOT_FOUND ? "NOT_FOUND" : x === REJECTION_LABEL.ALREADY ? "ALREADY_REGISTERED" : "NOT_APPROVED";
}
export const directionOf = (r: AttRow): "IN" | "OUT" => (r.kind === "checkIn" ? "IN" : r.kind === "checkOut" ? "OUT" : /out/i.test(r.operationType) ? "OUT" : "IN");

/** Warning cell format on approved rows: `ALREADY_REGISTERED (IN 09:12)`. */
export const packWarning = (warning: string | null, previous: string | null) => (warning ? (previous ? `${warning} (${previous})` : warning) : "");
export function unpackWarning(cell: string): { warning?: string; previous?: string } {
  const m = /^([A-Z_]+)(?: \((.*)\))?$/.exec(cell.trim());
  return m ? { warning: m[1]!, ...(m[2] ? { previous: m[2] } : {}) } : {};
}

/** Frontend `Op` (dashboard tables, recent list, search). */
export function opView(r: AttRow) {
  const out = outcomeOf(r);
  return {
    operationId: r.operationId, time: r.time, date: r.date, direction: directionOf(r), outcome: out, state: "COMPLETED",
    nationalId: r.nationalId || r.workerId, scanMethod: methodFromLabel(r.scanMethod),
    rejectionReason: r.rejectionReason === REJECTION_LABEL.NO_CHECK_IN ? "NO_CHECK_IN" : undefined,
    scannedBy: r.scannedBy, scannedUsername: r.scannedUsername, name: r.name || null, company: r.company || null, gate: r.gate,
    warning: r.kind === "rejected" ? undefined : unpackWarning(r.warning).warning,
  };
}

/** Frontend `ScanView`, reconstructed from the Excel row that holds the finished operation. */
export function scanViewFromRow(r: AttRow) {
  const out = outcomeOf(r), w = r.kind === "rejected" ? undefined : unpackWarning(r.warning);
  const worker = r.name ? {
    nationalId: r.nationalId, workerId: r.workerId, name: r.name, jobTitle: r.jobTitle, company: r.company,
    status: out === "APPROVED" ? "VALID" : r.rejectionReason === REJECTION_LABEL.TERMINATED ? "TERMINATED" : "VALID",
    terminationReason: r.rejectionReason === REJECTION_LABEL.TERMINATED && r.details ? r.details : undefined,
  } : undefined;
  return {
    operationId: r.operationId, state: "COMPLETED" as const, outcome: out, warning: w?.warning, scanMethod: methodFromLabel(r.scanMethod),
    rejectionReason: r.rejectionReason === REJECTION_LABEL.NO_CHECK_IN ? ("NO_CHECK_IN" as const) : undefined,
    scannedBy: r.scannedBy, scannedUsername: r.scannedUsername,
    previous: r.rejectionReason === REJECTION_LABEL.NO_CHECK_IN ? "NO_CHECK_IN" : out === "ALREADY_REGISTERED" ? r.details || undefined : w?.previous,
    direction: directionOf(r), date: r.date, time: r.time, worker,
  };
}

export const isoDay = (dateKey: string) => dayOf(dateKey);
