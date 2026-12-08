/**
 * CSV para abrir en Excel: UTF-8 con BOM, separador coma, fin de línea CRLF.
 * Los textos que empiezan con = + - @ (o tabulador/retorno) se anteponen con ' para que
 * Excel no los ejecute como fórmula (inyección CSV). Los importes no se tocan.
 */
export interface CsvColumn<T> {
  header: string;
  value: (row: T) => string | number | boolean | null | undefined;
  /** Importes y cantidades: se escriben tal cual, sin protección de fórmula. */
  numeric?: boolean;
}

const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(value: string | number | boolean | null | undefined, numeric = false): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (!numeric && FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv<T>(rows: readonly T[], columns: readonly CsvColumn<T>[]): string {
  const lines = [columns.map((c) => csvCell(c.header)).join(",")];
  for (const row of rows) lines.push(columns.map((c) => csvCell(c.value(row), c.numeric)).join(","));
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}
