import * as XLSX from "xlsx";

export type XlsxCell = string | number | null | undefined;

/** 숫자 셀 표시 형식 — 열 전체에 같은 형식(예: "0.000"), 또는 셀 값마다 형식을 정하는 함수 */
export type XlsxNumFmt = string | ((value: number) => string);

export interface XlsxSheet {
  name: string;
  headers: string[];
  rows: XlsxCell[][];
  /** numFmts[i]: i번째 열 숫자 셀의 표시 형식 (예: "0.000") */
  numFmts?: (XlsxNumFmt | undefined)[];
}

/** 열 정의 — 헤더·값·숫자 형식을 한 곳에 둬 열 위치가 어긋나지 않게 한다 */
export interface XlsxColumn<T> {
  header: string;
  value: (row: T) => XlsxCell;
  numFmt?: XlsxNumFmt;
}

/** 열 정의 배열로 headers/rows/numFmts 를 한 번에 만든다 */
export function buildSheet<T>(name: string, columns: XlsxColumn<T>[], rows: T[]): XlsxSheet {
  return {
    name,
    headers: columns.map(c => c.header),
    rows: rows.map(r => columns.map(c => c.value(r))),
    numFmts: columns.map(c => c.numFmt),
  };
}

function buildWorksheet({ headers, rows, numFmts }: XlsxSheet): XLSX.WorkSheet {
  const data = [headers, ...rows.map(r => r.map(v => v ?? ""))];
  const ws = XLSX.utils.aoa_to_sheet(data);
  ws["!cols"] = headers.map((_, ci) => {
    const maxLen = data.reduce((m, row) => {
      const s = String(row[ci] ?? "");
      // 한글 등 전각 문자는 폭 2로 계산
      const w = [...s].reduce((a, ch) => a + (ch.charCodeAt(0) > 127 ? 2 : 1), 0);
      return Math.max(m, w);
    }, 0);
    return { wch: Math.min(40, Math.max(8, maxLen + 2)) };
  });
  numFmts?.forEach((fmt, ci) => {
    if (!fmt) return;
    for (let ri = 1; ri < data.length; ri++) {
      const cell = ws[XLSX.utils.encode_cell({ r: ri, c: ci })] as XLSX.CellObject | undefined;
      if (cell && cell.t === "n") cell.z = typeof fmt === "function" ? fmt(cell.v as number) : fmt;
    }
  });
  return ws;
}

/** 시트명 규칙(금지 문자 → 공백, 31자) + 같은 이름이면 " (2)" 식으로 31자 안에서 유일하게 */
function uniqueSheetName(name: string, used: Set<string>): string {
  const base = name.replace(/[\\/:*?\[\]]/g, " ").slice(0, 31) || "Sheet1";
  let candidate = base;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    candidate = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** 여러 시트를 한 .xlsx 파일로 다운로드. 파일명 확장자는 자동 보정된다(.csv → .xlsx). */
export function exportXLSXSheets(sheets: XlsxSheet[], filename: string): void {
  const wb = XLSX.utils.book_new();
  const used = new Set<string>();
  for (const sheet of sheets) {
    XLSX.utils.book_append_sheet(wb, buildWorksheet(sheet), uniqueSheetName(sheet.name, used));
  }
  const withExt = filename.toLowerCase().endsWith(".xlsx")
    ? filename
    : filename.replace(/\.csv$/i, "") + ".xlsx";
  XLSX.writeFile(wb, withExt.replace(/[\\/:*?"<>|]/g, "_"));
}

/** 헤더+rows를 .xlsx로 다운로드. 파일명 확장자는 자동 보정된다(.csv → .xlsx). */
export function exportXLSX(
  headers: string[],
  rows: XlsxCell[][],
  filename: string,
  sheetName = "Sheet1"
): void {
  exportXLSXSheets([{ name: sheetName, headers, rows }], filename);
}
