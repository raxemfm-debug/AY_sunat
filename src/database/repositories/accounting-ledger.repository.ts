import type { AccountingPeriodRecord, AccountingPeriodStatus, AnnualCloseRecord, JournalEntry } from '../../modules/accounting/types.js';
import {
  ConcurrentAnnualCloseError,
  type AnnualCloseRepository,
  type AnnualCloseSnapshot,
  type CommitAnnualCloseInput,
} from '../../api/accounting/annual-close.repository.js';

export interface AccountingLedgerSnapshot {
  entries: JournalEntry[];
  periods: AccountingPeriodRecord[];
}

/** Otro proceso cambió el período (nuevo asiento, cierre o reapertura) entre la lectura y la escritura. */
export class ConcurrentPeriodChangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConcurrentPeriodChangeError';
  }
}

export interface IAccountingLedgerRepository {
  /** Asientos (con líneas) y períodos de la empresa; opcionalmente solo de un ejercicio "YYYY". */
  loadLedger(companyId: string, fiscalYear?: string): Promise<AccountingLedgerSnapshot>;
  findEntry(companyId: string, entryId: string): Promise<JournalEntry | null>;
  /**
   * Guarda un asiento validado. El número de asiento se asigna de forma atómica por período;
   * rechaza el asiento si el período o el ejercicio están cerrados (salvo asientos de cierre).
   */
  appendEntry(entry: JournalEntry): Promise<JournalEntry>;
  /** Cambia un asiento PENDING/DRAFT a POSTED verificando que su período siga abierto. */
  markEntryPosted(companyId: string, entryId: string): Promise<JournalEntry>;
  /**
   * Guarda el estado de un período (cierre o reapertura). `expectedStatus` es el estado
   * que el llamador leyó; si cambió entretanto, lanza ConcurrentPeriodChangeError.
   */
  savePeriod(record: AccountingPeriodRecord, expectedStatus: AccountingPeriodStatus): Promise<AccountingPeriodRecord>;
  isFiscalYearClosed(companyId: string, fiscalYear: string): Promise<boolean>;
}

const DEFAULT_ENTRY_ID = /^entry_.+_\d+$/;

/** El id por defecto incluye el número de asiento; se rehace con el número definitivo. */
export function resolveEntryId(entry: JournalEntry, entryNumber: number): string {
  return DEFAULT_ENTRY_ID.test(entry.id)
    ? `entry_${entry.companyId}_${entry.accountingPeriod}_${entryNumber}`
    : entry.id;
}

export function closedPeriodMessage(companyId: string, period: string): string {
  return `Período contable bloqueado: El período ${period} se encuentra cerrado para la empresa ${companyId}. No se pueden registrar nuevos asientos contables.`;
}

export function closedYearMessage(companyId: string, fiscalYear: string): string {
  return `Ejercicio contable bloqueado: ${fiscalYear} se encuentra cerrado para la empresa ${companyId}`;
}

const clone = <T>(value: T): T => structuredClone(value);

/**
 * Implementación en memoria con las mismas reglas que la de PostgreSQL. También sirve al cierre
 * anual (AnnualCloseRepository) sobre los mismos asientos y períodos, como en PostgreSQL, con una
 * revisión por ejercicio que sube con cada asiento, contabilización, cierre o reapertura mensual.
 */
export class MemoryAccountingLedgerRepository implements IAccountingLedgerRepository, AnnualCloseRepository {
  private readonly entries: JournalEntry[] = [];
  private readonly periods = new Map<string, AccountingPeriodRecord>();
  private readonly closedYears = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private readonly annualCloses = new Map<string, AnnualCloseRecord>();

  private bump(companyId: string, period: string): void {
    const key = `${companyId}_${period.slice(0, 4)}`;
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    // Como en PostgreSQL, enero también cambia la revisión del ejercicio anterior (su apertura).
    if (period.endsWith('-01')) {
      const previous = `${companyId}_${Number(period.slice(0, 4)) - 1}`;
      this.revisions.set(previous, (this.revisions.get(previous) ?? 0) + 1);
    }
  }

  /** Solo para pruebas y desarrollo: marca un ejercicio como cerrado. */
  markFiscalYearClosed(companyId: string, fiscalYear: string): void {
    this.closedYears.add(`${companyId}_${fiscalYear}`);
  }

  async loadLedger(companyId: string, fiscalYear?: string): Promise<AccountingLedgerSnapshot> {
    const inScope = (period: string) => !fiscalYear || period.startsWith(`${fiscalYear}-`);
    return {
      entries: this.entries
        .filter((e) => e.companyId === companyId && inScope(e.accountingPeriod))
        .sort((a, b) => a.accountingPeriod.localeCompare(b.accountingPeriod) || a.entryNumber - b.entryNumber)
        .map(clone),
      periods: Array.from(this.periods.values())
        .filter((p) => p.companyId === companyId && inScope(p.period))
        .sort((a, b) => a.period.localeCompare(b.period))
        .map(clone),
    };
  }

  async findEntry(companyId: string, entryId: string): Promise<JournalEntry | null> {
    const entry = this.entries.find((e) => e.companyId === companyId && e.id === entryId);
    return entry ? clone(entry) : null;
  }

  async appendEntry(entry: JournalEntry): Promise<JournalEntry> {
    const fiscalYear = entry.accountingPeriod.slice(0, 4);
    if (!entry.isClosing && (await this.isFiscalYearClosed(entry.companyId, fiscalYear))) {
      throw new Error(closedYearMessage(entry.companyId, fiscalYear));
    }
    if (!entry.isClosing && this.periods.get(`${entry.companyId}_${entry.accountingPeriod}`)?.status === 'CLOSED') {
      throw new Error(closedPeriodMessage(entry.companyId, entry.accountingPeriod));
    }
    const entryNumber = 1 + Math.max(
      0,
      ...this.entries
        .filter((e) => e.companyId === entry.companyId && e.accountingPeriod === entry.accountingPeriod)
        .map((e) => e.entryNumber),
    );
    const saved: JournalEntry = { ...clone(entry), id: resolveEntryId(entry, entryNumber), entryNumber };
    if (this.entries.some((e) => e.id === saved.id)) {
      throw new Error(`Ya existe un asiento contable con id ${saved.id}`);
    }
    this.entries.push(saved);
    this.bump(saved.companyId, saved.accountingPeriod);
    return clone(saved);
  }

  async markEntryPosted(companyId: string, entryId: string): Promise<JournalEntry> {
    const entry = this.entries.find((e) => e.companyId === companyId && e.id === entryId);
    if (!entry) throw new Error(`Asiento contable con id ${entryId} no encontrado`);
    if (this.periods.get(`${companyId}_${entry.accountingPeriod}`)?.status === 'CLOSED') {
      throw new Error(`No se puede contabilizar el asiento: el período ${entry.accountingPeriod} ya se encuentra cerrado`);
    }
    entry.status = 'POSTED';
    this.bump(companyId, entry.accountingPeriod);
    return clone(entry);
  }

  async savePeriod(record: AccountingPeriodRecord, expectedStatus: AccountingPeriodStatus): Promise<AccountingPeriodRecord> {
    const key = `${record.companyId}_${record.period}`;
    const current = this.periods.get(key)?.status ?? 'OPEN';
    if (current !== expectedStatus) {
      throw new ConcurrentPeriodChangeError(
        `El período ${record.period} cambió de estado (${current}) mientras se procesaba la operación. Vuelve a intentarlo.`,
      );
    }
    if (record.status === 'CLOSED') {
      const count = this.entries.filter((e) => e.companyId === record.companyId && e.accountingPeriod === record.period).length;
      if (count !== record.totalEntries) {
        throw new ConcurrentPeriodChangeError(
          `Se registraron asientos en ${record.period} mientras se validaba el cierre. Vuelve a ejecutar el cierre.`,
        );
      }
    }
    this.periods.set(key, clone(record));
    this.bump(record.companyId, record.period);
    return clone(record);
  }

  async isFiscalYearClosed(companyId: string, fiscalYear: string): Promise<boolean> {
    return this.closedYears.has(`${companyId}_${fiscalYear}`);
  }

  // ---- Cierre anual (AnnualCloseRepository)

  async loadSnapshot(companyId: string, fiscalYear: string): Promise<AnnualCloseSnapshot> {
    const from = `${fiscalYear}-01`;
    const to = `${Number(fiscalYear) + 1}-01`;
    const inRange = (period: string) => period >= from && period <= to;
    const record = this.annualCloses.get(`${companyId}_${fiscalYear}`);
    return {
      revision: this.revisions.get(`${companyId}_${fiscalYear}`) ?? 0,
      fiscalYearStatus: this.closedYears.has(`${companyId}_${fiscalYear}`) ? 'CLOSED' : 'OPEN',
      entries: this.entries
        .filter((e) => e.companyId === companyId && inRange(e.accountingPeriod))
        .sort((a, b) => a.accountingPeriod.localeCompare(b.accountingPeriod) || a.entryNumber - b.entryNumber)
        .map(clone),
      periods: Array.from(this.periods.values())
        .filter((p) => p.companyId === companyId && inRange(p.period))
        .sort((a, b) => a.period.localeCompare(b.period))
        .map(clone),
      closeRecord: record ? clone(record) : undefined,
    };
  }

  async commitAnnualClose(input: CommitAnnualCloseInput): Promise<void> {
    const key = `${input.companyId}_${input.fiscalYear}`;
    const nextYear = String(Number(input.fiscalYear) + 1);
    const opening = input.record.nextYearOpeningEntry;
    if ((this.revisions.get(key) ?? 0) !== input.expectedRevision) throw new ConcurrentAnnualCloseError();
    if (this.closedYears.has(key)) throw new ConcurrentAnnualCloseError('El ejercicio ya fue cerrado; actualiza la pantalla.');
    if (opening && this.closedYears.has(`${input.companyId}_${nextYear}`)) {
      throw new ConcurrentAnnualCloseError('El ejercicio siguiente ya está cerrado; no se puede registrar su apertura.');
    }
    const inserted = [...input.record.closingEntries, ...(opening ? [opening] : [])];
    const taken = new Set(this.entries.map((e) => e.id));
    const numbers = new Set(this.entries.map((e) => `${e.companyId}_${e.accountingPeriod}_${e.entryNumber}`));
    if (inserted.some((e) => taken.has(e.id) || numbers.has(`${e.companyId}_${e.accountingPeriod}_${e.entryNumber}`))) {
      throw new ConcurrentAnnualCloseError('Ya existe un asiento con ese identificador o correlativo; actualiza la pantalla.');
    }
    // Sin await entre la validación y la escritura: atómico dentro del proceso.
    for (const entry of inserted) this.entries.push(clone(entry));
    this.annualCloses.set(key, clone(input.record));
    this.closedYears.add(key);
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    if (opening) this.bump(input.companyId, opening.accountingPeriod);
  }
}
