import { Decimal } from 'decimal.js';
import type { CpeDocumentInput } from './types.js';

/** Cuota de una factura al crédito, ya normalizada (importe con 2 decimales). */
export interface CreditTermsInstallment {
  /** 1 → Cuota001 en el XML. */
  number: number;
  amount: string;
  dueDate: string;
}

/**
 * Datos de la factura al crédito (RS 193-2020/SUNAT, campos 64-A y 64-B del Anexo 1):
 * monto neto pendiente de pago y monto/vencimiento de cada cuota.
 */
export interface CreditTerms {
  pendingAmount: string;
  installments: CreditTermsInstallment[];
}

/**
 * Arma las condiciones del crédito igual que el XML.
 * Solo aplica a facturas (01) al crédito con cuotas; en cualquier otro caso devuelve undefined.
 * El monto neto pendiente es el importe total: el sistema aún no maneja retenciones ni detracciones,
 * que la norma manda descontar.
 */
export function buildCreditTerms(input: CpeDocumentInput, totalPagar: string): CreditTerms | undefined {
  if (input.cpeType !== '01' || input.paymentMethod !== 'CREDITO' || !input.installments?.length) return undefined;
  return {
    pendingAmount: new Decimal(totalPagar).toFixed(2),
    installments: input.installments.map((cuota, index) => ({
      number: index + 1,
      amount: new Decimal(cuota.amount).toFixed(2),
      dueDate: cuota.dueDate,
    })),
  };
}

/** "Cuota001", "Cuota002"... como en cac:PaymentTerms. */
export function installmentLabel(number: number): string {
  return `Cuota${String(number).padStart(3, '0')}`;
}
