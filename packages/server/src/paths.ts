import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface DataPaths {
  root: string;
  db: string;
  inbox: string;
  imported: string;
  backups: string;
  raw: string;
  logs: string;
  /** Kept originals: pay stubs, tax forms, statements. */
  documents: string;
  /** What the Downloads scan has already looked at. */
  documentScan: string;
}

/** Real data lives outside the repo and outside iCloud. See docs/PLAN.md. */
export function dataPaths(root = process.env.FH_DATA_DIR ?? defaultRoot()): DataPaths {
  return {
    root,
    db: join(root, "finance.db"),
    inbox: join(root, "inbox"),
    imported: join(root, "imported"),
    backups: join(root, "backups"),
    raw: join(root, "raw"),
    logs: join(root, "logs"),
    documents: join(root, "documents"),
    documentScan: join(root, "document-scan.json"),
  };
}

function defaultRoot(): string {
  return join(homedir(), "Library", "Application Support", "finance-hub");
}

export function ensureDataDirs(paths: DataPaths): void {
  for (const dir of [paths.root, paths.inbox, paths.imported, paths.backups, paths.raw, paths.logs, paths.documents]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
