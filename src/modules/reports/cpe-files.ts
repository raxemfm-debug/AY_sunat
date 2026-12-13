import type { CompanyEntity, CpeDocumentEntity, CpeItemEntity } from "../../database/repositories/types.js";
import type { PrintableCpe } from "../printing/types.js";
import type { Pdt621SaleDocument } from "../pdt621/types.js";
import { modifiedRefFromPayload } from "./sales-register.js";
import { printableCredit } from "../printing/credit-terms.js";
import { isGratuitousAffectation } from "../../core/tax-engine/validators.js";

/** Base de cada línea tal como se calculó al emitir (el XML guarda la base referencial de las gratuitas). */
function storedBases(doc: CpeDocumentEntity): Array<string | undefined> {
  const items = (doc.rawPayload as { items?: Array<{ baseAmount?: string }> } | null)?.items;
  return Array.isArray(items) ? items.map((i) => i?.baseAmount) : [];
}

/** Nombre base oficial: {RUC}-{TIPO}-{SERIE}-{CORRELATIVO}, igual que el ZIP enviado a SUNAT. */
export function cpeBaseName(ruc: string, doc: Pick<CpeDocumentEntity, "cpeType" | "series" | "correlative">): string {
  return `${ruc}-${doc.cpeType}-${doc.series}-${doc.correlative}`;
}

/**
 * Vuelve a armar la representación impresa con los datos guardados del comprobante.
 * El hash es el del XML firmado, así que el QR y el hash coinciden con los del PDF original.
 */
export function printableFromStored(company: CompanyEntity, doc: CpeDocumentEntity, items: readonly CpeItemEntity[]): PrintableCpe {
  if (!doc.xmlHash) throw new Error("El comprobante no tiene hash: no llegó a firmarse.");
  const modified = doc.cpeType === "07" ? modifiedRefFromPayload(doc) : undefined;
  const bases = storedBases(doc);
  const reason = (doc.rawPayload as { creditNoteInfo?: { discrepancyCode?: string; discrepancyReason?: string } }).creditNoteInfo;
  return {
    type: doc.cpeType as PrintableCpe["type"],
    series: doc.series,
    number: String(doc.correlative).padStart(8, "0"),
    issueDate: doc.issueDate,
    issueTime: doc.issueTime,
    paymentMethod: doc.paymentMethod,
    credit: doc.pendingAmount && doc.installments?.length
      ? printableCredit({ pendingAmount: doc.pendingAmount, installments: doc.installments })
      : undefined,
    issuer: { ruc: company.ruc, legalName: company.legalName, tradeName: company.tradeName, address: company.addressLine },
    customer: {
      documentType: doc.clientDocType,
      documentNumber: doc.clientDocNumber,
      name: doc.clientName,
      address: doc.clientAddress,
      countryCode: clientCountryFromPayload(doc),
    },
    lines: [...items]
      .sort((a, b) => a.lineNumber - b.lineNumber)
      .map((item) => {
        const free = isGratuitousAffectation(item.affectationType);
        // Gratuitas: no se cobra nada, así que la base es la referencial guardada (o cantidad × valor unitario).
        const freeBase = bases[item.lineNumber - 1] ?? (Number(item.quantity) * Number(item.unitValue)).toFixed(2);
        return {
          quantity: Number(item.quantity),
          unitCode: item.unitCode,
          description: item.description,
          unitValue: Number(item.unitValue),
          unitPrice: Number(item.unitPrice),
          lineExtensionAmount: free
            ? Number(Number(freeBase).toFixed(2))
            : Number((Number(item.totalAmount) - Number(item.igvAmount)).toFixed(2)),
          igvAmount: Number(item.igvAmount),
          totalAmount: Number(item.totalAmount),
          free: free || undefined,
        };
      }),
    totals: {
      taxable: Number(doc.operacionesGravadas),
      exempt: Number(doc.operacionesExoneradas),
      unaffected: Number(doc.operacionesInafectas),
      free: Number(doc.operacionesGratuitas),
      export: Number(doc.operacionesExportacion ?? 0),
      igv: Number(doc.montoIgv),
      total: Number(doc.totalPagar),
      currency: doc.currency,
      amountInWords: doc.totalLetras,
    },
    hashCpe: doc.xmlHash,
    modifiedDocument: modified
      ? {
          documentType: modified.cpeType as "01" | "03",
          series: modified.series,
          number: String(modified.correlative).padStart(8, "0"),
          reasonCode: reason?.discrepancyCode ?? "",
          reasonDescription: reason?.discrepancyReason ?? "",
        }
      : undefined,
  } as PrintableCpe;
}

/** Comprobante emitido → documento de venta de la preliquidación (importes positivos; el cálculo resta las notas). */
/**
 * Documento de venta para la preliquidación 621.
 * `modifiedIssueDates` (número completo → fecha) ubica cada nota de crédito en la casilla 100 o 102.
 */
export function saleFromStoredCpe(
  doc: CpeDocumentEntity,
  modifiedIssueDates: ReadonlyMap<string, string> = new Map(),
): Pdt621SaleDocument | null {
  if (doc.cpeType !== "01" && doc.cpeType !== "03" && doc.cpeType !== "07") return null;
  const modified = doc.cpeType === "07" ? modifiedRefFromPayload(doc) : undefined;
  const modifiedIssueDate = modified
    ? modifiedIssueDates.get(`${modified.series}-${String(modified.correlative).padStart(8, "0")}`)
    : undefined;
  return {
    modifiedIssueDate,
    cpeType: doc.cpeType,
    series: doc.series,
    correlative: doc.correlative,
    issueDate: doc.issueDate,
    status: doc.status,
    currency: doc.currency,
    exchangeRate: doc.exchangeRate,
    taxableBase: doc.operacionesGravadas,
    igvAmount: doc.montoIgv,
    exoneratedAmount: doc.operacionesExoneradas,
    inaffectedAmount: doc.operacionesInafectas,
    exportAmount: doc.operacionesExportacion ?? "0.00",
  };
}

/** País del adquirente guardado al emitir (exportaciones). */
function clientCountryFromPayload(doc: CpeDocumentEntity): string | undefined {
  const value = (doc.rawPayload as { clientCountryCode?: unknown } | undefined)?.clientCountryCode;
  return typeof value === "string" && /^[A-Z]{2}$/.test(value) ? value : undefined;
}
