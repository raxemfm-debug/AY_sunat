import { Decimal } from 'decimal.js';
import { CpeDocumentCalculationResult, CpeDocumentInput, CalculatedItem, IgvAffectationCode } from './types.js';
import { getTaxConfigForYear, getTaxRegimeConfig } from './tax-config.js';
import { UNIDENTIFIED_CLIENT_MAX_PEN, isGratuitousAffectation, resolveOperationType, validateCpeInput } from './validators.js';
import { numberToWordsPeru } from './number-to-words.js';

Decimal.set({ precision: 24, rounding: Decimal.ROUND_HALF_UP });

const IGV_RATE = new Decimal('0.18');
const ZERO = new Decimal(0);
const TWO_DECIMALS = 2;

function roundMoney(value: Decimal): Decimal {
  return value.toDecimalPlaces(TWO_DECIMALS, Decimal.ROUND_HALF_UP);
}

function calculateItem(item: CpeDocumentInput['items'][number]): CalculatedItem {
  const quantity = new Decimal(item.quantity);
  const inputPrice = new Decimal(item.unitPrice);
  const discountPercentage = new Decimal(item.discountPercentage ?? 0).div(100);
  const explicitDiscount = new Decimal(item.discountAmount ?? 0);
  const isExonerated = item.affectationType.startsWith('2');
  const isInafect = item.affectationType.startsWith('3');
  const isExport = item.affectationType === '40';
  const isGratuitous = isGratuitousAffectation(item.affectationType);
  const hasIgv = !isExonerated && !isInafect && !isExport;

  let unitValue: Decimal;
  let unitPrice: Decimal;
  let grossBase: Decimal;

  if (item.priceIncludesIgv && hasIgv) {
    unitValue = inputPrice.div(new Decimal(1).plus(IGV_RATE));
    unitPrice = inputPrice;
  } else if (item.priceIncludesIgv) {
    unitValue = inputPrice;
    unitPrice = inputPrice;
  } else {
    unitValue = inputPrice;
    unitPrice = hasIgv ? inputPrice.mul(new Decimal(1).plus(IGV_RATE)) : inputPrice;
  }

  grossBase = unitValue.mul(quantity);
  const percentageDiscount = grossBase.mul(discountPercentage);
  const discountAmount = roundMoney(percentageDiscount.plus(explicitDiscount));
  const baseAmount = roundMoney(Decimal.max(ZERO, grossBase.minus(discountAmount)));
  const igvAmount = isGratuitous || !hasIgv ? ZERO : roundMoney(baseAmount.mul(IGV_RATE));
  const totalAmount = isGratuitous ? ZERO : roundMoney(baseAmount.plus(igvAmount));

  // Transferencia gratuita: no se cobra nada. Se informa el valor referencial (sin IGV) y, si el
  // retiro está gravado (11-16), el IGV que corresponde a ese valor y que asume el emisor.
  const valueReferenceGratuitous = isGratuitous ? baseAmount.toFixed(2) : undefined;
  const referentialIgvAmount = isGratuitous ? roundMoney(hasIgv ? baseAmount.mul(IGV_RATE) : ZERO).toFixed(2) : undefined;

  return {
    id: item.id,
    code: item.code,
    description: item.description,
    quantity: quantity.toFixed(4),
    unitCode: item.unitCode ?? 'NIU',
    unitValue: roundMoney(unitValue).toFixed(2),
    unitPrice: roundMoney(unitPrice).toFixed(2),
    baseAmount: baseAmount.toFixed(2),
    discountAmount: discountAmount.toFixed(2),
    igvAmount: igvAmount.toFixed(2),
    totalAmount: totalAmount.toFixed(2),
    affectationType: item.affectationType as IgvAffectationCode,
    isGratuitous,
    valueReferenceGratuitous,
    referentialIgvAmount,
  };
}

export function calculateCpe(input: CpeDocumentInput): CpeDocumentCalculationResult {
  const regimeConfig = getTaxRegimeConfig(input.company.taxRegime);
  if (!regimeConfig.allowedCpeTypes.includes(input.cpeType)) {
    throw new Error(`El régimen ${regimeConfig.name} no permite emitir comprobantes tipo ${input.cpeType}.`);
  }

  const validationErrors = validateCpeInput(input);
  if (validationErrors.length > 0) {
    throw new Error(`Errores de validación del comprobante:\n- ${validationErrors.join('\n- ')}`);
  }

  const year = Number(input.issueDate.slice(0, 4));
  const calculatedItems = input.items.map(calculateItem);
  let operacionesGravadas = ZERO;
  let operacionesExoneradas = ZERO;
  let operacionesInafectas = ZERO;
  let operacionesGratuitas = ZERO;
  let igvGratuitas = ZERO;
  let operacionesExportacion = ZERO;
  let totalDescuentos = ZERO;
  let montoIgv = ZERO;
  let totalOperaciones = ZERO;

  for (const item of calculatedItems) {
    const affectation = item.affectationType;
    if (item.isGratuitous) {
      operacionesGratuitas = operacionesGratuitas.plus(item.valueReferenceGratuitous ?? 0);
      igvGratuitas = igvGratuitas.plus(item.referentialIgvAmount ?? 0);
    } else if (affectation.startsWith('2')) {
      operacionesExoneradas = operacionesExoneradas.plus(item.baseAmount);
    } else if (affectation === '40') {
      operacionesExportacion = operacionesExportacion.plus(item.baseAmount);
    } else if (affectation.startsWith('3')) {
      operacionesInafectas = operacionesInafectas.plus(item.baseAmount);
    } else {
      operacionesGravadas = operacionesGravadas.plus(item.baseAmount);
      montoIgv = montoIgv.plus(item.igvAmount);
    }
    totalDescuentos = totalDescuentos.plus(item.discountAmount);
    totalOperaciones = totalOperaciones.plus(item.totalAmount);
  }

  const descuentoGlobal = roundMoney(new Decimal(input.globalDiscountAmount ?? 0));
  const totalPagar = roundMoney(totalOperaciones.minus(descuentoGlobal));
  const subTotal = roundMoney(
    operacionesGravadas.plus(operacionesExoneradas).plus(operacionesInafectas).plus(operacionesExportacion).minus(descuentoGlobal),
  );
  const config = getTaxConfigForYear(year);

  if (input.cpeType === '03' && input.client.docType === '0') {
    // Boleta a clientes varios: solo hasta S/ 700 (en dólares, convertido con el tipo de cambio).
    const totalPen = input.currency === 'USD' ? totalPagar.mul(new Decimal(input.exchangeRate ?? 0)) : totalPagar;
    if (roundMoney(totalPen).greaterThan(UNIDENTIFIED_CLIENT_MAX_PEN)) {
      throw new Error(
        `Errores de validación del comprobante:\n- Una boleta de más de S/ ${UNIDENTIFIED_CLIENT_MAX_PEN} (esta suma S/ ${roundMoney(totalPen).toFixed(2)}) debe identificar al cliente con su nombre y documento de identidad.`,
      );
    }
  }

  if (input.installments?.length) {
    // Sin retenciones ni detracciones, el monto neto pendiente de pago es el importe total.
    const sumInstallments = input.installments.reduce((acc, cuota) => acc.plus(new Decimal(cuota.amount)), ZERO);
    if (!roundMoney(sumInstallments).equals(totalPagar)) {
      throw new Error(
        `Errores de validación del comprobante:\n- La suma de las cuotas (${roundMoney(sumInstallments).toFixed(2)}) debe ser igual al importe pendiente de pago (${totalPagar.toFixed(2)}).`,
      );
    }
  }

  // Comprobantes con descuento global deben distribuir el descuento por tipo de afectación.
  // La asignación proporcional se incluye en el payload como pendiente de aplicar según regla SUNAT validada.
  const totals = {
    operacionesGravadas: roundMoney(operacionesGravadas).toFixed(2),
    operacionesExoneradas: roundMoney(operacionesExoneradas).toFixed(2),
    operacionesInafectas: roundMoney(operacionesInafectas).toFixed(2),
    operacionesGratuitas: roundMoney(operacionesGratuitas).toFixed(2),
    igvGratuitas: roundMoney(igvGratuitas).toFixed(2),
    operacionesExportacion: roundMoney(operacionesExportacion).toFixed(2),
    totalDescuentos: roundMoney(totalDescuentos.plus(descuentoGlobal)).toFixed(2),
    descuentoGlobal: descuentoGlobal.toFixed(2),
    montoIgv: roundMoney(montoIgv).toFixed(2),
    subTotal: subTotal.toFixed(2),
    totalPagar: totalPagar.toFixed(2),
    totalEnLetras: numberToWordsPeru(totalPagar.toNumber(), input.currency),
  };

  const paddedCorrelative = String(input.correlative).padStart(8, '0');
  return {
    header: {
      cpeType: input.cpeType,
      series: input.series,
      correlative: input.correlative,
      fullNumber: `${input.series}-${paddedCorrelative}`,
      issueDate: input.issueDate,
      currency: input.currency,
      exchangeRate: input.exchangeRate === undefined ? undefined : new Decimal(input.exchangeRate).toFixed(4),
    },
    client: input.client,
    items: calculatedItems,
    totals,
    sunatXmlReadyPayload: {
      customizationID: '2.0',
      // Catálogo 51: 0101 venta interna o 0200-0208 exportación. La nota de crédito no lo informa.
      profileID: resolveOperationType(input),
      ...(input.serviceUseCountry ? { serviceUseCountry: input.serviceUseCountry.trim().toUpperCase() } : {}),
      ...(input.client.countryCode ? { clientCountryCode: input.client.countryCode } : {}),
      id: `${input.series}-${paddedCorrelative}`,
      issueDate: input.issueDate,
      issueTime: input.issueTime ?? '00:00:00',
      invoiceTypeCode: input.cpeType,
      documentCurrencyCode: input.currency,
      taxInclusiveAmount: totals.totalPagar,
      taxExclusiveAmount: totals.subTotal,
      igvTaxAmount: totals.montoIgv,
      lineCountNumeric: calculatedItems.length,
      note: totals.totalEnLetras,
      items: calculatedItems.map((item) => ({
        description: item.description,
        quantity: item.quantity,
        unitCode: item.unitCode,
        unitValue: item.unitValue,
        unitPrice: item.unitPrice,
        baseAmount: item.baseAmount,
        igvAmount: item.igvAmount,
        totalAmount: item.totalAmount,
        igvAffectationCode: item.affectationType,
        isGratuitous: item.isGratuitous,
      })),
      taxYearConfig: {
        year: config.year,
        igvRate: config.igvRate,
      },
    },
  };
}
