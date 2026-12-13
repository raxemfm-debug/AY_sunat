import {
  CpeDocumentInput,
  IdentityDocTypeCode,
  IgvAffectationCode,
  CreditNoteTypeCode,
} from './types.js';

const VALID_IDENTITY_DOC_TYPES: IdentityDocTypeCode[] = ['0', '1', '4', '6', '7'];
const VALID_IGV_AFFECTATION_CODES: IgvAffectationCode[] = [
  '10', '11', '12', '13', '14', '15', '16', '17',
  '20', '21', '30', '31', '32', '33', '34', '35', '36', '40',
];
const VALID_CREDIT_NOTE_TYPES: CreditNoteTypeCode[] = [
  '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13',
];

export function validateRuc(ruc: string): string[] {
  const errors: string[] = [];
  if (!/^\d{11}$/.test(ruc)) {
    errors.push('El RUC debe contener exactamente 11 dígitos.');
    return errors;
  }
  const prefix = ruc.slice(0, 2);
  if (!['10', '15', '17', '20'].includes(prefix)) {
    errors.push('El prefijo del RUC no corresponde a un tipo válido de contribuyente peruano.');
  }
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const sum = weights.reduce((acc, weight, i) => acc + Number(ruc[i]) * weight, 0);
  const remainder = 11 - (sum % 11);
  const checkDigit = remainder === 10 ? 0 : remainder === 11 ? 1 : remainder;
  if (checkDigit !== Number(ruc[10])) {
    errors.push('El dígito verificador del RUC no es válido.');
  }
  return errors;
}

export function validateIdentityDocument(docType: IdentityDocTypeCode, docNumber: string): string[] {
  const errors: string[] = [];
  if (!VALID_IDENTITY_DOC_TYPES.includes(docType)) {
    errors.push(`Tipo de documento de identidad no soportado: ${docType}`);
    return errors;
  }
  if (!/^\d+$/.test(docNumber)) {
    errors.push('El número de documento debe contener solo dígitos.');
    return errors;
  }
  if (docType === '1' && docNumber.length !== 8) errors.push('El DNI debe contener exactamente 8 dígitos.');
  if (docType === '6' && docNumber.length !== 11) errors.push('El RUC del cliente debe contener exactamente 11 dígitos.');
  if (docType === '4' && (docNumber.length < 8 || docNumber.length > 12)) errors.push('El Carnet de Extranjería debe contener entre 8 y 12 dígitos.');
  if (docType === '7' && (docNumber.length < 6 || docNumber.length > 12)) errors.push('El pasaporte debe contener entre 6 y 12 dígitos.');
  return errors;
}

/** SUNAT rechaza con 2022 un nombre de adquirente de menos de 3 caracteres. */
export const MIN_CLIENT_NAME_LENGTH = 3;

/** Documento y nombre por defecto de una boleta a "clientes varios" (sin documento de identidad). */
export const UNIDENTIFIED_CLIENT = { docType: '0', docNumber: '00000000', name: 'CLIENTES VARIOS' } as const;

/**
 * Importe máximo de una boleta sin identificar al adquirente: por encima de S/ 700
 * el Reglamento de Comprobantes de Pago exige su nombre y documento de identidad.
 */
export const UNIDENTIFIED_CLIENT_MAX_PEN = '700.00';

/** Qué documento de identidad admite cada comprobante. */
export function validateClientForDocument(input: CpeDocumentInput): string[] {
  const docType = input.client.docType;
  const modifies = input.cpeType === '07' ? input.creditNoteInfo?.modifiedDocType : undefined;
  if ((input.cpeType === '01' || modifies === '01') && docType !== '6') {
    return ['La factura y su nota de crédito exigen un cliente con RUC (tipo de documento 6).'];
  }
  if (input.cpeType === '01' && docType === '0') return ['Una factura no se emite a clientes varios.'];
  return [];
}

/**
 * Afectaciones no onerosas del Catálogo 07: retiros gravados 11-16, exonerado 21 e inafectos 31-36.
 * (17 es IVAP y 10/20/30/40 son operaciones onerosas.)
 */
export const GRATUITOUS_AFFECTATIONS: ReadonlySet<string> = new Set(['11', '12', '13', '14', '15', '16', '21', '31', '32', '33', '34', '35', '36']);

export function isGratuitousAffectation(code: string): boolean {
  return GRATUITOUS_AFFECTATIONS.has(code);
}

export const MAX_INSTALLMENTS = 60;

/** Reglas de forma de las cuotas; la suma contra el total se comprueba al calcular. */
export function validateInstallments(input: CpeDocumentInput): string[] {
  const errors: string[] = [];
  const installments = input.installments ?? [];
  if (input.paymentMethod === 'CONTADO') {
    if (installments.length) errors.push('Las cuotas solo se indican en ventas al crédito.');
    return errors;
  }
  if (input.cpeType !== '01') {
    if (installments.length) errors.push('Las cuotas solo se informan en facturas (01).');
    return errors;
  }
  if (!installments.length) {
    errors.push('Una factura al crédito debe indicar al menos una cuota con importe y fecha de vencimiento (SUNAT 3249).');
    return errors;
  }
  if (installments.length > MAX_INSTALLMENTS) errors.push(`Se admiten como máximo ${MAX_INSTALLMENTS} cuotas.`);
  installments.forEach((cuota, index) => {
    const n = index + 1;
    const amount = Number(cuota.amount);
    if (!Number.isFinite(amount) || amount <= 0) errors.push(`Cuota ${n}: el importe debe ser mayor a cero.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cuota.dueDate ?? '') || Number.isNaN(Date.parse(`${cuota.dueDate}T00:00:00Z`))) {
      errors.push(`Cuota ${n}: la fecha de vencimiento debe tener formato YYYY-MM-DD.`);
    } else if (cuota.dueDate <= input.issueDate) {
      errors.push(`Cuota ${n}: el vencimiento (${cuota.dueDate}) debe ser posterior a la emisión (${input.issueDate}).`);
    }
  });
  return errors;
}

export function validateCpeInput(input: CpeDocumentInput): string[] {
  const errors: string[] = [];

  errors.push(...validateRuc(input.company.ruc).map((e) => `Empresa: ${e}`));
  errors.push(...validateIdentityDocument(input.client.docType, input.client.docNumber).map((e) => `Cliente: ${e}`));

  if (!input.company.legalName.trim()) errors.push('La razón social / nombre del emisor es obligatoria.');
  if (!input.client.name.trim()) errors.push('El nombre o razón social del cliente es obligatorio.');
  else if (input.client.name.trim().length < MIN_CLIENT_NAME_LENGTH) {
    errors.push(`El nombre o razón social del cliente debe tener al menos ${MIN_CLIENT_NAME_LENGTH} caracteres (SUNAT 2022).`);
  }
  errors.push(...validateClientForDocument(input));
  if (!/^\d{6}$/.test(input.company.address.ubigeo)) errors.push('El ubigeo debe contener exactamente 6 dígitos.');

  const expectedPrefix = input.cpeType === '01' ? 'F' : input.cpeType === '03' ? 'B' : null;
  if (expectedPrefix && !new RegExp(`^${expectedPrefix}[A-Z0-9]{3}$`).test(input.series)) {
    errors.push(`La serie ${input.series} no es válida para el tipo de comprobante ${input.cpeType}.`);
  }
  if (input.cpeType === '07' && !/^[A-Z0-9]{4}$/.test(input.series)) {
    errors.push('La serie de la nota de crédito debe contener cuatro caracteres alfanuméricos.');
  }
  if (!Number.isInteger(input.correlative) || input.correlative <= 0) errors.push('El correlativo debe ser un entero positivo.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.issueDate)) errors.push('La fecha de emisión debe tener formato YYYY-MM-DD.');
  if (!['PEN', 'USD'].includes(input.currency)) errors.push(`Moneda no soportada: ${input.currency}`);
  if (input.currency === 'USD' && (!input.exchangeRate || Number(input.exchangeRate) <= 0)) {
    errors.push('Se requiere un tipo de cambio positivo para comprobantes en USD.');
  }
  if (input.items.length === 0) errors.push('El comprobante debe contener al menos un ítem.');

  input.items.forEach((item, index) => {
    if (!item.description.trim()) errors.push(`Ítem ${index + 1}: la descripción es obligatoria.`);
    if (!VALID_IGV_AFFECTATION_CODES.includes(item.affectationType)) errors.push(`Ítem ${index + 1}: código de afectación IGV inválido (${item.affectationType}).`);
    if (Number(item.quantity) <= 0) errors.push(`Ítem ${index + 1}: la cantidad debe ser mayor a cero.`);
    if (Number(item.unitPrice) < 0) errors.push(`Ítem ${index + 1}: el precio unitario no puede ser negativo.`);
    if (item.discountPercentage && (Number(item.discountPercentage) < 0 || Number(item.discountPercentage) > 100)) {
      errors.push(`Ítem ${index + 1}: el descuento porcentual debe estar entre 0 y 100.`);
    }
    if (isGratuitousAffectation(item.affectationType)) {
      if (!(Number(item.unitPrice) > 0)) {
        errors.push(`Ítem ${index + 1}: una transferencia gratuita (${item.affectationType}) debe indicar su valor referencial en unitPrice (mayor a cero).`);
      }
      if (Number(item.discountPercentage ?? 0) !== 0 || Number(item.discountAmount ?? 0) !== 0) {
        errors.push(`Ítem ${index + 1}: una transferencia gratuita no admite descuentos.`);
      }
    }
  });

  if (input.cpeType === '07') {
    if (!input.creditNoteInfo) {
      errors.push('La nota de crédito requiere información del documento afectado y tipo de nota.');
    } else {
      if (!VALID_CREDIT_NOTE_TYPES.includes(input.creditNoteInfo.discrepancyCode)) {
        errors.push(`Código de tipo de nota de crédito inválido: ${input.creditNoteInfo.discrepancyCode}`);
      }
      if (!input.creditNoteInfo.discrepancyReason.trim()) errors.push('La descripción de la nota de crédito es obligatoria.');
      if (!input.creditNoteInfo.modifiedDocSeries) errors.push('La serie del documento afectado es obligatoria.');
      if (!Number.isInteger(input.creditNoteInfo.modifiedDocCorrelative) || input.creditNoteInfo.modifiedDocCorrelative <= 0) {
        errors.push('El correlativo del documento afectado debe ser un entero positivo.');
      }
    }
  }

  errors.push(...validateInstallments(input));

  if (input.cpeType !== '07' && input.creditNoteInfo) {
    errors.push('La información de nota de crédito solo puede enviarse para comprobantes tipo 07.');
  }

  return errors;
}

/** Código de establecimiento anexo registrado en SUNAT: 4 dígitos ("0000" = domicilio fiscal). */
export function normalizeEstablishmentCode(value: string | undefined): string {
  if (value === undefined) return '0000';
  const code = value.trim();
  if (!/^\d{4}$/.test(code)) {
    throw new Error(`Código de establecimiento inválido: "${value}". Debe tener 4 dígitos (0000 = domicilio fiscal).`);
  }
  return code;
}
