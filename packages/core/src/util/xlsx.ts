/**
 * Just enough of the Excel (.xlsx) format to read a workbook's cell values as
 * text. The caller supplies `read(path)`, which returns one file from inside
 * the zip (the server uses `unzip -p`), so this stays free of Node.
 *
 * Each sheet becomes one "page": a first line `Sheet: <name>`, then one line
 * per row with cells separated by tabs, placed by column so an empty cell
 * keeps its spot. Numbers come back as Excel stored them; dates stored as
 * numbers stay serial numbers (see `excelDate`).
 */

export function isXlsx(bytes: Uint8Array, filename: string): boolean {
  return /\.xlsx$/i.test(filename) && bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&amp;/g, "&");

/** The text of every `<t>` inside a fragment (shared strings and inline strings can be split into runs). */
const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1]!)).join("");

const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

/** "AB12" → 27 (0-based column). */
function columnIndex(ref: string): number {
  const letters = ref.match(/^[A-Z]+/)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export interface Sheet {
  name: string;
  rows: string[][];
}

export async function readXlsx(read: (path: string) => Promise<string | null>): Promise<Sheet[]> {
  const workbook = await read("xl/workbook.xml");
  if (!workbook) throw new Error("Not an Excel workbook (no xl/workbook.xml).");
  const rels = (await read("xl/_rels/workbook.xml.rels")) ?? "";
  const target = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], "Id");
    const t = attr(m[0], "Target");
    if (id && t) target.set(id, t.startsWith("/") ? t.slice(1) : `xl/${t}`);
  }
  const sharedXml = (await read("xl/sharedStrings.xml")) ?? "";
  const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]!));

  const sheets: Sheet[] = [];
  let n = 0;
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    n++;
    const name = decode(attr(m[0], "name") ?? `Sheet${n}`);
    const rid = attr(m[0], "r:id");
    const path = (rid && target.get(rid)) || `xl/worksheets/sheet${n}.xml`;
    const xml = await read(path);
    if (!xml) continue;
    const rows: string[][] = [];
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>|<row\b[^>]*\/>/g)) {
      const row: string[] = [];
      for (const c of (r[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const head = `<c${c[1]}>`;
        const body = c[2] ?? "";
        const type = attr(head, "t");
        const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let value = "";
        if (type === "s" && v !== undefined) value = shared[Number(v)] ?? "";
        else if (type === "inlineStr") value = texts(body);
        else if (v !== undefined) value = decode(v);
        const col = attr(head, "r") ? columnIndex(attr(head, "r")!) : row.length;
        while (row.length < col) row.push("");
        row[col] = value.replace(/[\t\r\n]+/g, " ").trim();
      }
      while (row.length && row.at(-1) === "") row.pop();
      rows.push(row);
    }
    sheets.push({ name, rows });
  }
  return sheets;
}

/** Sheets as text pages: `Sheet: <name>`, then tab-separated rows. */
export function sheetsToPages(sheets: Sheet[]): string[] {
  return sheets.map((s) => [`Sheet: ${s.name}`, ...s.rows.map((r) => r.join("\t"))].join("\n"));
}

/** Pages written by `sheetsToPages`, back into sheets. */
export function pagesToSheets(pages: string[]): Sheet[] {
  const out: Sheet[] = [];
  for (const page of pages) {
    const [first, ...lines] = page.split("\n");
    const name = first?.match(/^Sheet: (.*)$/)?.[1];
    if (name === undefined) continue;
    out.push({ name, rows: lines.map((l) => l.split("\t")) });
  }
  return out;
}

/** A date cell as YYYY-MM-DD: ISO text, US m/d/yyyy, or an Excel serial number. */
export function excelDate(value: string | undefined): string | null {
  const v = value?.trim();
  if (!v) return null;
  const iso = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${us[1]!.padStart(2, "0")}-${us[2]!.padStart(2, "0")}`;
  if (/^\d{4,5}(\.\d+)?$/.test(v)) {
    // Excel's day 0 is 1899-12-30 (it counts a 1900 leap day that never was).
    const ms = Date.UTC(1899, 11, 30) + Math.floor(Number(v)) * 86_400_000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  return null;
}
