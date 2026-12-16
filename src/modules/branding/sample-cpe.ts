import type { CompanyEntity } from "../../database/repositories/types.js";
import type { PrintableCpe, PrintFormat } from "../printing/types.js";

export const PREVIEW_WATERMARK = "MUESTRA SIN VALOR TRIBUTARIO";

/**
 * Comprobante de muestra para la vista previa del diseño. Usa los datos reales de la empresa
 * como emisor, un cliente y montos ficticios, y la marca de agua deja claro que no es un comprobante.
 */
export function sampleCpe(company: CompanyEntity, format: PrintFormat): PrintableCpe {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Lima" });
  const isTicket = format === "ticket-80mm";
  const fiscalAddress = [company.addressLine, company.district, company.province, company.department]
    .filter((part) => typeof part === "string" && part.trim())
    .join(", ");
  return {
    type: isTicket ? "03" : "01",
    series: isTicket ? "B000" : "F000",
    number: "00000001",
    issueDate: today,
    issueTime: "10:00:00",
    paymentMethod: "Contado",
    issuer: {
      ruc: company.ruc,
      legalName: company.legalName,
      tradeName: company.tradeName,
      address: fiscalAddress || company.addressLine,
    },
    customer: isTicket
      ? { documentType: "1", documentNumber: "00000000", name: "CLIENTE DE MUESTRA" }
      : { documentType: "6", documentNumber: "20000000001", name: "CLIENTE DE MUESTRA S.A.C.", address: "Dirección del cliente" },
    lines: [
      { quantity: 2, unitCode: "NIU", description: "Producto de muestra", unitValue: 50, unitPrice: 59, lineExtensionAmount: 100, igvAmount: 18, totalAmount: 118 },
      { quantity: 1, unitCode: "ZZ", description: "Servicio de muestra", unitValue: 100, unitPrice: 118, lineExtensionAmount: 100, igvAmount: 18, totalAmount: 118 },
    ],
    totals: { taxable: 200, exempt: 0, unaffected: 0, free: 0, igv: 36, total: 236, currency: "PEN", amountInWords: "DOSCIENTOS TREINTA Y SEIS CON 00/100 SOLES" },
    hashCpe: "MUESTRA-SIN-VALOR-TRIBUTARIO",
    qrPayload: `${company.ruc}|${isTicket ? "03" : "01"}|MUESTRA|SIN VALOR TRIBUTARIO`,
  };
}
