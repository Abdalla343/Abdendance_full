/** One Excel table (header row + data rows). Implemented by Microsoft Graph in production. */
export interface SheetGateway {
  readonly label: string;
  /** Creates the table when the worksheet has none (writing `seedHeaders` first if the sheet is empty). */
  ensureReady(seedHeaders: string[]): Promise<{ created: boolean }>;
  headers(): Promise<string[]>;
  /** Number of data rows (a table that only holds its placeholder blank row counts as 0). */
  rowCount(): Promise<number>;
  readRows(start: number, count: number): Promise<unknown[][]>;
  appendRows(rows: unknown[][]): Promise<void>;
  /** 0-based data-row indexes; the implementation deletes bottom-up. */
  deleteRows(indexes: number[]): Promise<void>;
  clearRows(): Promise<void>;
  addColumns(names: string[]): Promise<void>;
  setTextFormat(headerNames: string[]): Promise<void>;
  describe(): Promise<Record<string, unknown>>;
}

/** Excel/Graph problem. `transient` = worth retrying later (throttling, file locked, network). */
export class ExcelError extends Error {
  constructor(message: string, public status = 0, public code = "", public transient = false) { super(message); }
}
