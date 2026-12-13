import { Decimal } from "decimal.js";
import type {
  CalculatedItem,
  CpeDocumentCalculationResult,
  CpeDocumentInput,
} from '../../core/tax-engine/types.js';
import { SUPPORTED_CPE_TYPES, UBL_NAMESPACES, type UblXmlOptions } from './types.js';
import { resolveOperationType } from '../../core/tax-engine/validators.js';

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
const CATALOG = {
  documentType: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01',
  identityType: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06',
  igvAffectation: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo07',
  creditNoteReason: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo09',
  operationType: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo51',
  priceType: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo16',
} as const;

export function escapeXml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function tag(name: string, value: unknown, attrs = ''): string {
  return `<${name}${attrs}>${escapeXml(value)}</${name}>`;
}

function amount(value: string): string {
  if (!/^-?\d+\.\d{2}$/.test(value)) {
    throw new Error(`Importe monetario no tiene formato de 2 decimales: ${value}`);
  }
  return value;
}

function validateDocument(input: CpeDocumentInput, result: CpeDocumentCalculationResult): void {
  if (!SUPPORTED_CPE_TYPES.includes(input.cpeType)) {
    throw new Error(`Tipo de CPE no soportado: ${input.cpeType}`);
  }
  if (input.cpeType !== result.header.cpeType) {
    throw new Error('El tipo de documento de entrada no coincide con el resultado calculado.');
  }
  if (input.cpeType === '07' && !input.creditNoteInfo) {
    throw new Error('La Nota de Crédito requiere creditNoteInfo.');
  }
  if (!result.items.length) throw new Error('El comprobante debe contener al menos un ítem.');
  const unsupported = result.items.find((item) => !(item.affectationType in TAX_SCHEMES));
  if (unsupported) {
    throw new Error(`Afectación IGV ${unsupported.affectationType} aún no está implementada; no se generó XML. Se admiten 10, 20, 30 y 40 (onerosas) y las gratuitas 11-16, 21 y 31-36.`);
  }
}

/**
 * Tributo de cada afectación onerosa soportada (Catálogo 05 y 07):
 * 10 gravado → 1000 IGV, 20 exonerado → 9997 EXO, 30 inafecto → 9998 INA, 40 exportación → 9995 EXP.
 */
const TAX_SCHEMES: Record<string, { id: string; name: string; typeCode: string }> = {
  '10': { id: '1000', name: 'IGV', typeCode: 'VAT' },
  '20': { id: '9997', name: 'EXO', typeCode: 'VAT' },
  '30': { id: '9998', name: 'INA', typeCode: 'FRE' },
  // Exportación de bienes o servicios (Catálogo 05: 9995 EXP).
  '40': { id: '9995', name: 'EXP', typeCode: 'FRE' },
  // Transferencias gratuitas (Catálogo 05: 9996 GRA).
  ...Object.fromEntries(
    ['11', '12', '13', '14', '15', '16', '21', '31', '32', '33', '34', '35', '36'].map((code) => [code, { id: '9996', name: 'GRA', typeCode: 'FRE' }]),
  ),
};

function taxScheme(code: keyof typeof TAX_SCHEMES | string): string {
  const scheme = TAX_SCHEMES[code];
  return `<cac:TaxScheme>${tag('cbc:ID', scheme.id, ' schemeID="UN/ECE 5153" schemeAgencyID="6"')}${tag('cbc:Name', scheme.name)}${tag('cbc:TaxTypeCode', scheme.typeCode)}</cac:TaxScheme>`;
}

function placeholderSignature(signatureId: string): string {
  // Estructura XMLDSig mínima válida requerida por el esquema UBL / xmldsig-core
  return `  <ext:UBLExtensions>
    <ext:UBLExtension>
      <ext:ExtensionContent>
        <ds:Signature Id="${escapeXml(signatureId)}">
          <ds:SignedInfo>
            <ds:CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/>
            <ds:SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#rsa-sha1"/>
            <ds:Reference URI="">
              <ds:Transforms>
                <ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
              </ds:Transforms>
              <ds:DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha1"/>
              <ds:DigestValue>eHl6</ds:DigestValue>
            </ds:Reference>
          </ds:SignedInfo>
          <ds:SignatureValue>eHl6</ds:SignatureValue>
        </ds:Signature>
      </ext:ExtensionContent>
    </ext:UBLExtension>
  </ext:UBLExtensions>`;
}

function signatureDeclaration(companyRuc: string, signatureId: string): string {
  return `  <cac:Signature>
    ${tag('cbc:ID', companyRuc)}
    <cac:SignatoryParty><cac:PartyIdentification>${tag('cbc:ID', companyRuc)}</cac:PartyIdentification><cac:PartyName>${tag('cbc:Name', companyRuc)}</cac:PartyName></cac:SignatoryParty>
    <cac:DigitalSignatureAttachment><cac:ExternalReference>${tag('cbc:URI', `#${signatureId}`)}</cac:ExternalReference></cac:DigitalSignatureAttachment>
  </cac:Signature>`;
}

/** Código de establecimiento anexo: 4 dígitos; "0000" (domicilio fiscal) si falta o es inválido. */
export function establishmentCode(value: string | undefined): string {
  const code = value?.trim() ?? '';
  return /^\d{4}$/.test(code) ? code : '0000';
}

function supplierParty(input: CpeDocumentInput): string {
  const c = input.company;
  return `  <cac:AccountingSupplierParty><cac:Party>
    <cac:PartyIdentification>${tag('cbc:ID', c.ruc, ` schemeID="6" schemeName="Documento de Identidad" schemeAgencyName="PE:SUNAT" schemeURI="${CATALOG.identityType}"`)}</cac:PartyIdentification>
    <cac:PartyName>${tag('cbc:Name', c.tradeName || c.legalName)}</cac:PartyName>
    <cac:PartyLegalEntity>${tag('cbc:RegistrationName', c.legalName)}
      <cac:RegistrationAddress>
        ${tag('cbc:ID', c.address.ubigeo)}${tag('cbc:AddressTypeCode', establishmentCode(c.address.establishmentCode), ' listAgencyName="PE:SUNAT" listName="Establecimientos anexos"')}${tag('cbc:CityName', c.address.province)}${tag('cbc:CountrySubentity', c.address.department)}${tag('cbc:District', c.address.district)}
        <cac:AddressLine>${tag('cbc:Line', c.address.addressLine)}</cac:AddressLine>
        <cac:Country>${tag('cbc:IdentificationCode', 'PE', ' listID="ISO 3166-1" listAgencyName="United Nations Economic Commission for Europe"')}</cac:Country>
      </cac:RegistrationAddress>
    </cac:PartyLegalEntity>
  </cac:Party></cac:AccountingSupplierParty>`;
}

function customerParty(input: CpeDocumentInput): string {
  const c = input.client;
  return `  <cac:AccountingCustomerParty><cac:Party>
    <cac:PartyIdentification>${tag('cbc:ID', c.docNumber, ` schemeID="${escapeXml(c.docType)}" schemeName="Documento de Identidad" schemeAgencyName="PE:SUNAT" schemeURI="${CATALOG.identityType}"`)}</cac:PartyIdentification>
    <cac:PartyLegalEntity>${tag('cbc:RegistrationName', c.name)}${customerAddress(input)}</cac:PartyLegalEntity>
  </cac:Party></cac:AccountingCustomerParty>`;
}

/** Dirección y país del adquirente: solo se informan cuando el país viene indicado (exportación). */
function customerAddress(input: CpeDocumentInput): string {
  const country = input.client.countryCode;
  if (!country) return '';
  const line = input.client.address?.trim() ? `<cac:AddressLine>${tag('cbc:Line', input.client.address.trim())}</cac:AddressLine>` : '';
  return `<cac:RegistrationAddress>${line}<cac:Country>${tag('cbc:IdentificationCode', country, ' listID="ISO 3166-1" listAgencyName="United Nations Economic Commission for Europe" listName="Country"')}</cac:Country></cac:RegistrationAddress>`;
}

/** País de uso, explotación o aprovechamiento del servicio exportado (0201 y 0208; SUNAT 3098/3099). */
function serviceDelivery(input: CpeDocumentInput): string {
  const country = input.serviceUseCountry?.trim().toUpperCase();
  if (!country) return '';
  return `\n  <cac:Delivery><cac:DeliveryLocation><cac:Address><cac:Country>${tag('cbc:IdentificationCode', country, ' listID="ISO 3166-1" listAgencyName="United Nations Economic Commission for Europe" listName="Country"')}</cac:Country></cac:Address></cac:DeliveryLocation></cac:Delivery>`;
}

/** Leyenda del Catálogo 52 para comprobantes con transferencias gratuitas. */
export const FREE_TRANSFER_LEGEND = 'TRANSFERENCIA GRATUITA DE UN BIEN Y/O SERVICIO PRESTADO GRATUITAMENTE';

function freeTransferNote(result: CpeDocumentCalculationResult): string {
  if (result.totals.operacionesGratuitas === '0.00') return '';
  return `\n  ${tag('cbc:Note', FREE_TRANSFER_LEGEND, ' languageLocaleID="1002"')}`;
}

function commonMetadata(input: CpeDocumentInput, result: CpeDocumentCalculationResult, profileId: string): string {
  const { header, totals } = result;
  return `  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID schemeAgencyName="PE:SUNAT">2.0</cbc:CustomizationID>
  ${tag('cbc:ProfileID', profileId, ` schemeName="Tipo de Operacion" schemeAgencyName="PE:SUNAT" schemeURI="${CATALOG.operationType}"`)}
  ${tag('cbc:ID', header.fullNumber)}
  ${tag('cbc:IssueDate', header.issueDate)}
  ${tag('cbc:IssueTime', input.issueTime ?? '00:00:00')}
  ${tag('cbc:InvoiceTypeCode', header.cpeType, ` listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="${CATALOG.documentType}" listID="${profileId}" name="Tipo de Operacion"`)}
  ${tag('cbc:Note', totals.totalEnLetras, ' languageLocaleID="1000"')}${freeTransferNote(result)}
  ${tag('cbc:DocumentCurrencyCode', header.currency, ' listID="ISO 4217 Alpha" listName="Currency" listAgencyName="United Nations Economic Commission for Europe"')}`;
}

/** Un TaxSubtotal por tributo con importe; el IGV va siempre que haya gravadas o no haya otra cosa. */
function taxTotal(result: CpeDocumentCalculationResult): string {
  const currency = result.header.currency;
  const cur = ` currencyID="${currency}"`;
  const { operacionesGravadas, operacionesExoneradas, operacionesInafectas, montoIgv } = result.totals;
  const subtotals: Array<[string, string, string]> = [];
  if (operacionesExoneradas !== '0.00') subtotals.push(['20', amount(operacionesExoneradas), '0.00']);
  if (operacionesInafectas !== '0.00') subtotals.push(['30', amount(operacionesInafectas), '0.00']);
  if (result.totals.operacionesExportacion && result.totals.operacionesExportacion !== '0.00') {
    subtotals.push(['40', amount(result.totals.operacionesExportacion), '0.00']);
  }
  if (result.totals.operacionesGratuitas !== '0.00') {
    subtotals.push(['11', amount(result.totals.operacionesGratuitas), amount(result.totals.igvGratuitas ?? '0.00')]);
  }
  if (operacionesGravadas !== '0.00' || montoIgv !== '0.00' || subtotals.length === 0) {
    subtotals.unshift(['10', amount(operacionesGravadas), amount(montoIgv)]);
  }
  const body = subtotals
    .map(([code, base, tax]) => `    <cac:TaxSubtotal>${tag('cbc:TaxableAmount', base, cur)}${tag('cbc:TaxAmount', tax, cur)}
      <cac:TaxCategory>${taxScheme(code)}</cac:TaxCategory>
    </cac:TaxSubtotal>`)
    .join('\n');
  return `  <cac:TaxTotal>${tag('cbc:TaxAmount', amount(montoIgv), cur)}
${body}
  </cac:TaxTotal>`;
}

function legalMonetaryTotal(result: CpeDocumentCalculationResult): string {
  const currency = result.header.currency;
  const subtotal = amount(result.totals.subTotal);
  const total = amount(result.totals.totalPagar);
  return `  <cac:LegalMonetaryTotal>
    ${tag('cbc:LineExtensionAmount', subtotal, ` currencyID="${currency}"`)}
    ${tag('cbc:TaxExclusiveAmount', subtotal, ` currencyID="${currency}"`)}
    ${tag('cbc:TaxInclusiveAmount', total, ` currencyID="${currency}"`)}
    ${tag('cbc:PayableAmount', total, ` currencyID="${currency}"`)}
  </cac:LegalMonetaryTotal>`;
}

/** Tasa informada en la línea según la afectación. */
const LINE_PERCENT: Record<string, string> = { '10': '18.00', '20': '18.00', '30': '18.00', '40': '18.00' };

function lineTax(item: CalculatedItem, currency: string): string {
  // En una línea gratuita el tributo informado es el IGV referencial (no cobrado) del retiro.
  const tax = amount(item.isGratuitous ? item.referentialIgvAmount ?? '0.00' : item.igvAmount);
  return `    <cac:TaxTotal>${tag('cbc:TaxAmount', tax, ` currencyID="${currency}"`)}
      <cac:TaxSubtotal>${tag('cbc:TaxableAmount', amount(item.baseAmount), ` currencyID="${currency}"`)}${tag('cbc:TaxAmount', tax, ` currencyID="${currency}"`)}
        <cac:TaxCategory>${tag('cbc:Percent', LINE_PERCENT[item.affectationType] ?? '18.00')}${tag('cbc:TaxExemptionReasonCode', item.affectationType, ` listAgencyName="PE:SUNAT" listName="Afectacion del IGV" listURI="${CATALOG.igvAffectation}"`)}
          ${taxScheme(item.affectationType)}
        </cac:TaxCategory></cac:TaxSubtotal>
    </cac:TaxTotal>`;
}

function lineItem(item: CalculatedItem): string {
  const sellerCode = item.code
    ? `<cac:SellersItemIdentification>${tag('cbc:ID', item.code)}</cac:SellersItemIdentification>`
    : '';
  return `    <cac:Item>${tag('cbc:Description', item.description)}${sellerCode}</cac:Item>`;
}

function invoiceLine(item: CalculatedItem, index: number, currency: string): string {
  return `  <cac:InvoiceLine>
    ${tag('cbc:ID', index)}
    ${tag('cbc:InvoicedQuantity', item.quantity, ` unitCode="${escapeXml(item.unitCode)}"`)}
    ${tag('cbc:LineExtensionAmount', amount(item.baseAmount), ` currencyID="${currency}"`)}
    <cac:PricingReference><cac:AlternativeConditionPrice>${tag('cbc:PriceAmount', amount(item.isGratuitous ? item.unitValue : item.unitPrice), ` currencyID="${currency}"`)}${tag('cbc:PriceTypeCode', item.isGratuitous ? '02' : '01', ` listName="Tipo de Precio" listAgencyName="PE:SUNAT" listURI="${CATALOG.priceType}"`)}</cac:AlternativeConditionPrice></cac:PricingReference>
${lineTax(item, currency)}
${lineItem(item)}
    <cac:Price>${tag('cbc:PriceAmount', amount(item.isGratuitous ? '0.00' : item.unitValue), ` currencyID="${currency}"`)}</cac:Price>
  </cac:InvoiceLine>`;
}

function creditNoteLine(item: CalculatedItem, index: number, currency: string): string {
  return invoiceLine(item, index, currency)
    .replace('<cac:InvoiceLine>', '<cac:CreditNoteLine>')
    .replace('</cac:InvoiceLine>', '</cac:CreditNoteLine>')
    .replaceAll("cbc:InvoicedQuantity", "cbc:CreditedQuantity");
}

function xmlPrefix(options: UblXmlOptions): string {
  return options.includeXmlDeclaration === false ? '' : `${XML_DECLARATION}\n`;
}

/** Generates an unsigned UBL 2.1 XML draft for invoice (01), receipt (03), or credit note (07). */
export function generateUblXml(
  result: CpeDocumentCalculationResult,
  input: CpeDocumentInput,
  options: UblXmlOptions = {},
): string {
  validateDocument(input, result);
  const currency = result.header.currency;
  const prefix = xmlPrefix(options);
  const signatureId = options.signatureId ?? 'SignatureSP';

  if (input.cpeType === '07') {
    return generateCreditNote(result, input, signatureId, prefix, currency);
  }

  const profileId = options.profileId ?? resolveOperationType(input);
  const lines = result.items.map((item, i) => invoiceLine(item, i + 1, currency)).join('\n');
  const payment = paymentTerms(input, result, currency);
  return `${prefix}<Invoice ${UBL_NAMESPACES.invoice}>\n${placeholderSignature(signatureId)}\n${commonMetadata(input, result, profileId)}\n${signatureDeclaration(input.company.ruc, signatureId)}\n${supplierParty(input)}\n${customerParty(input)}${serviceDelivery(input)}\n${payment}\n${taxTotal(result)}\n${legalMonetaryTotal(result)}\n${lines}\n</Invoice>`;
}

/**
 * Forma de pago. Al crédito SUNAT exige el monto neto pendiente y al menos una cuota
 * (Cuota001, Cuota002...) con importe y vencimiento; si faltan, rechaza con el error 3249.
 */
function paymentTerms(input: CpeDocumentInput, result: CpeDocumentCalculationResult, currency: string): string {
  if (input.paymentMethod === 'CONTADO') {
    return `  <cac:PaymentTerms>${tag('cbc:ID', 'FormaPago')}${tag('cbc:PaymentMeansID', 'Contado')}</cac:PaymentTerms>`;
  }
  const cur = ` currencyID="${escapeXml(currency)}"`;
  const installments = input.installments ?? [];
  const header = `  <cac:PaymentTerms>${tag('cbc:ID', 'FormaPago')}${tag('cbc:PaymentMeansID', 'Credito')}${tag('cbc:Amount', amount(result.totals.totalPagar), cur)}</cac:PaymentTerms>`;
  const cuotas = installments.map((cuota, index) => {
    const id = `Cuota${String(index + 1).padStart(3, '0')}`;
    return `  <cac:PaymentTerms>${tag('cbc:ID', 'FormaPago')}${tag('cbc:PaymentMeansID', id)}${tag('cbc:Amount', amount(new Decimal(cuota.amount).toFixed(2)), cur)}${tag('cbc:PaymentDueDate', cuota.dueDate)}</cac:PaymentTerms>`;
  });
  return [header, ...cuotas].join('\n');
}

function generateCreditNote(
  result: CpeDocumentCalculationResult,
  input: CpeDocumentInput,
  signatureId: string,
  prefix: string,
  currency: string,
): string {
  const info = input.creditNoteInfo!;
  const modifiedNumber = `${info.modifiedDocSeries}-${String(info.modifiedDocCorrelative).padStart(8, '0')}`;
  const header = `  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID schemeAgencyName="PE:SUNAT">2.0</cbc:CustomizationID>
  ${tag('cbc:ID', result.header.fullNumber)}
  ${tag('cbc:IssueDate', result.header.issueDate)}
  ${tag('cbc:IssueTime', input.issueTime ?? '00:00:00')}
  ${tag('cbc:Note', result.totals.totalEnLetras, ' languageLocaleID="1000"')}${freeTransferNote(result)}
  ${tag('cbc:DocumentCurrencyCode', currency, ' listID="ISO 4217 Alpha" listName="Currency" listAgencyName="United Nations Economic Commission for Europe"')}`;
  const discrepancy = `  <cac:DiscrepancyResponse>${tag('cbc:ReferenceID', modifiedNumber)}${tag('cbc:ResponseCode', info.discrepancyCode, ` listAgencyName="PE:SUNAT" listName="Tipo de nota de credito" listURI="${CATALOG.creditNoteReason}"`)}${tag('cbc:Description', info.discrepancyReason)}</cac:DiscrepancyResponse>`;
  const billing = `  <cac:BillingReference><cac:InvoiceDocumentReference>${tag('cbc:ID', modifiedNumber)}${tag('cbc:DocumentTypeCode', info.modifiedDocType, ` listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="${CATALOG.documentType}"`)}</cac:InvoiceDocumentReference></cac:BillingReference>`;
  const lines = result.items.map((item, i) => creditNoteLine(item, i + 1, currency)).join('\n');
  return `${prefix}<CreditNote ${UBL_NAMESPACES.creditNote}>\n${placeholderSignature(signatureId)}\n${header}\n${discrepancy}\n${billing}\n${signatureDeclaration(input.company.ruc, signatureId)}\n${supplierParty(input)}\n${customerParty(input)}\n${taxTotal(result)}\n${legalMonetaryTotal(result)}\n${lines}\n</CreditNote>`;
}
