import type { CreditTerms } from '../../core/tax-engine/credit-terms.js';
import type { PrintableCreditTerms } from './types.js';

/** Condiciones del crédito (guardadas o recién calculadas) → formato de la representación impresa. */
export function printableCredit(terms: CreditTerms | undefined): PrintableCreditTerms | undefined {
  if (!terms?.installments.length) return undefined;
  return {
    pendingAmount: Number(terms.pendingAmount),
    installments: terms.installments.map((cuota) => ({ number: cuota.number, amount: Number(cuota.amount), dueDate: cuota.dueDate })),
  };
}

/** "Cuota 001" para la representación impresa. */
export function printableInstallmentLabel(number: number): string {
  return `Cuota ${String(number).padStart(3, '0')}`;
}

const PAYMENT_LABELS: Record<string, string> = { CONTADO: 'Contado', CREDITO: 'Crédito' };

/** "CREDITO" → "Crédito"; cualquier otro valor se muestra tal cual. */
export function paymentMethodLabel(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return PAYMENT_LABELS[value.toUpperCase()] ?? value;
}
