import { cellText, normHeader } from "../workers/parse.js";

/** The four Excel Online sources. */
export type SheetKind = "workers" | "checkIn" | "checkOut" | "rejected";
export type AttKind = "checkIn" | "checkOut" | "rejected";

export type FieldKey =
  | "date" | "nationalId" | "workerId" | "name" | "jobTitle" | "company" | "status" | "time" | "operationId" | "timestampIso"
  | "scannedBy" | "scannedUsername" | "operationType" | "rejectionReason" | "scanMethod" | "warning" | "gate" | "details";

export interface FieldDef { key: FieldKey; header: string; aliases: string[]; required: boolean; text?: boolean }

const f = (key: FieldKey, header: string, aliases: string[], required = false, text = false): FieldDef => ({ key, header, aliases: [header, ...aliases].map(normHeader), required, text });

const common = (timeHeader: string): FieldDef[] => [
  f("date", "Date", ["التاريخ"], true, true),
  f("nationalId", "National ID Number", ["nationalid", "nid"], true, true),
  f("workerId", "ID Card", ["idcardnumber", "workerid", "employeeid"], false, true),
  f("name", "Name", ["workername", "fullname"], true),
  f("jobTitle", "jobTitle", ["job", "position"]),
  f("company", "nameCompany", ["company", "companyname"], true),
  f("status", "Status", []),
  f("time", timeHeader, ["time", "timecheckin", "timecheckout"], true, true),
  f("operationId", "Operation ID", ["operationid"], true, true),
  f("timestampIso", "Timestamp (ISO)", ["timestamp", "timestampiso"], true, true),
  f("scannedBy", "Scanned By", []),
  f("scannedUsername", "Scanned By Username", []),
  f("operationType", "Operation Type", []),
  f("rejectionReason", "Rejection Reason", []),
  f("scanMethod", "Operation Scan", []),
  f("warning", "Warning", []),
  f("gate", "Gate", []),
];

export const FIELDS: Record<AttKind, FieldDef[]> = {
  checkIn: common("timeCheckIn"),
  checkOut: common("timeCheckOut"),
  rejected: [
    f("workerId", "Employee ID", ["idcard", "workerid", "idcardnumber"], false, true),
    f("nationalId", "National ID Number", ["nationalid", "nid"], false, true),
    f("name", "Name", ["workername", "fullname"]),
    f("date", "Date", ["التاريخ"], true, true),
    f("time", "Time", ["timecheckin", "timecheckout"], true),
    f("operationType", "Operation Type", [], true),
    f("rejectionReason", "Rejection Reason", [], true),
    f("operationId", "Operation ID", ["operationid"], true, true),
    f("timestampIso", "Timestamp (ISO)", ["timestamp", "timestampiso"], true, true),
    f("company", "Company", ["namecompany", "companyname"]),
    f("details", "Details", ["status", "reason"]),
    f("jobTitle", "jobTitle", ["job", "position"]),
    f("scannedBy", "Scanned By", []),
    f("scannedUsername", "Scanned By Username", []),
    f("scanMethod", "Operation Scan", []),
    f("gate", "Gate", []),
  ],
};

export const canonicalHeaders = (k: AttKind) => FIELDS[k].map((x) => x.header);

export class ExcelSchemaError extends Error {
  readonly code = "EXCEL_SCHEMA";
  constructor(message: string, public missing: string[] = []) { super(message); }
}

export interface ColumnMap { kind: AttKind; index: Partial<Record<FieldKey, number>>; width: number; missing: FieldKey[]; missingRequired: FieldKey[]; headers: string[] }

/** Maps the REAL header row of a sheet to logical fields (alias, case and spacing tolerant). */
export function resolveColumns(kind: AttKind, headers: string[]): ColumnMap {
  const index: Partial<Record<FieldKey, number>> = {};
  const normed = headers.map((h) => normHeader(cellText(h)));
  for (const def of FIELDS[kind]) {
    const i = normed.findIndex((h, pos) => def.aliases.includes(h) && !Object.values(index).includes(pos));
    if (i >= 0) index[def.key] = i;
  }
  const missing = FIELDS[kind].filter((d) => index[d.key] === undefined);
  return { kind, index, width: headers.length, headers, missing: missing.map((d) => d.key), missingRequired: missing.filter((d) => d.required).map((d) => d.key) };
}
