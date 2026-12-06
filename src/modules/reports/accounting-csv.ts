import type { GeneralLedger, JournalEntry, TrialBalance } from "../accounting/types.js";
import { toCsv } from "./csv.js";

/** Libro Diario: una fila por línea de asiento. */
export function journalToCsv(entries: readonly JournalEntry[]): string {
  const rows = entries.flatMap((entry) =>
    entry.lines.map((line) => ({ entry, line })),
  );
  return toCsv(rows, [
    { header: "Asiento", value: (r) => r.entry.entryNumber, numeric: true },
    { header: "Fecha", value: (r) => r.entry.entryDate },
    { header: "Glosa", value: (r) => r.line.glosa ?? r.entry.glosa },
    { header: "Cuenta", value: (r) => r.line.accountCode },
    { header: "Denominación", value: (r) => r.line.accountName },
    { header: "Debe", value: (r) => r.line.debit, numeric: true },
    { header: "Haber", value: (r) => r.line.credit, numeric: true },
    { header: "Documento", value: (r) => r.line.referenceDoc ?? r.entry.originDocument?.fullNumber },
    { header: "Estado", value: (r) => r.entry.status ?? "POSTED" },
  ]);
}

/** Libro Mayor: movimientos por cuenta con saldo acumulado. */
export function ledgerToCsv(ledger: GeneralLedger): string {
  const rows = ledger.accounts.flatMap((account) => account.movements.map((movement) => ({ account, movement })));
  return toCsv(rows, [
    { header: "Cuenta", value: (r) => r.account.accountCode },
    { header: "Denominación", value: (r) => r.account.accountName },
    { header: "Asiento", value: (r) => r.movement.entryNumber, numeric: true },
    { header: "Fecha", value: (r) => r.movement.entryDate },
    { header: "Glosa", value: (r) => r.movement.glosa },
    { header: "Debe", value: (r) => r.movement.debit, numeric: true },
    { header: "Haber", value: (r) => r.movement.credit, numeric: true },
    { header: "Saldo", value: (r) => r.movement.runningBalance, numeric: true },
  ]);
}

/** Balance de Comprobación con fila final de totales. */
export function trialBalanceToCsv(balance: TrialBalance): string {
  const rows = [
    ...balance.rows,
    {
      accountCode: "",
      accountName: "TOTALES",
      debitSum: balance.totalDebitSum,
      creditSum: balance.totalCreditSum,
      debtorBalance: balance.totalDebtorBalance,
      creditorBalance: balance.totalCreditorBalance,
    },
  ];
  return toCsv(rows, [
    { header: "Cuenta", value: (r) => r.accountCode },
    { header: "Denominación", value: (r) => r.accountName },
    { header: "Sumas Debe", value: (r) => r.debitSum, numeric: true },
    { header: "Sumas Haber", value: (r) => r.creditSum, numeric: true },
    { header: "Saldo deudor", value: (r) => r.debtorBalance, numeric: true },
    { header: "Saldo acreedor", value: (r) => r.creditorBalance, numeric: true },
  ]);
}
