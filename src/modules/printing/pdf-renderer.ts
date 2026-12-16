import PDFDocument from 'pdfkit';
import { paymentMethodLabel, printableInstallmentLabel } from './credit-terms.js';
import QRCode from 'qrcode';
import type { PrintableCpe, PrintFormat, PrintOptions, SanitizedBranding } from './types.js';
import {
  buildSunatQrPayload,
  documentTypeLabel,
  mergeBranding,
  money,
} from './sunat-qr.js';
import { validateAndSanitizeCpe, CpeValidationError } from './cpe-validator.js';
import {
  validateAndSanitizeBranding,
  DEFAULT_TICKET_LOGO_FIT,
  sanitizeLogoFit,
} from './branding-validator.js';

type PdfDoc = InstanceType<typeof PDFDocument>;

/** Domicilio fiscal y, si es distinta, la dirección comercial. */
function addressLines(fiscal: string | undefined, commercial: string | undefined): string[] {
  const lines: string[] = [];
  const f = fiscal?.trim();
  const c = commercial?.trim();
  if (f) lines.push(f);
  if (c && c.toLowerCase() !== f?.toLowerCase()) lines.push(f ? `Dirección comercial: ${c}` : c);
  return lines;
}

/** Texto diagonal, tenue, centrado en la página; no mueve la posición de escritura ni salta de página. */
function drawWatermark(doc: PdfDoc, text: string): void {
  const { width, height } = doc.page;
  const x = doc.x, y = doc.y;
  const diagonal = Math.hypot(width, height);
  doc.save();
  doc.font('Helvetica-Bold').fontSize(10);
  // Que el texto ocupe como mucho el 70 % de la diagonal.
  const size = Math.max(8, Math.min(44, (10 * diagonal * 0.7) / doc.widthOfString(text)));
  doc.fontSize(size);
  const textWidth = doc.widthOfString(text);
  doc.rotate(-Math.atan2(height, width) * 180 / Math.PI, { origin: [width / 2, height / 2] });
  doc.fillColor('#DC2626').fillOpacity(0.12);
  doc.text(text, width / 2 - textWidth / 2, height / 2 - size / 2, { lineBreak: false });
  doc.restore();
  doc.x = x;
  doc.y = y;
}
const INK = '#1F2937';
const MUTED = '#64748B';
const LINE = '#CBD5E1';
const PALE = '#F1F5F9';
const PAGE_WIDTH = 595.28;
const A4_LEFT = 38;
const A4_RIGHT = 38;
const A4_CONTENT = PAGE_WIDTH - A4_LEFT - A4_RIGHT;


/** "SON: ..." una sola vez: el importe en letras ya puede venir con el prefijo. */
/** Leyenda impresa cuando el comprobante incluye transferencias gratuitas. */
export const FREE_TRANSFER_PRINT_LEGEND = 'TRANSFERENCIA GRATUITA';

/** Las líneas gratuitas se marcan para que se lea que el precio es referencial y no se cobra. */
function lineDescription(item: { description: string; free?: boolean }): string {
  return item.free ? `${item.description} (GRATUITO - VALOR REFERENCIAL)` : item.description;
}

function amountInWordsLine(words: string): string {
  return `SON: ${words.replace(/^\s*SON:\s*/i, '')}`;
}


const IDENTITY_LABELS: Record<string, string> = { '1': 'DNI', '4': 'C.E.', '6': 'RUC', '7': 'PASAPORTE' };

/** "DNI 12345678", "RUC 20100070970"; clientes varios (tipo 0 sin número) se imprime "Sin documento". */
export function customerDocument(customer: { documentType: string; documentNumber: string }): string {
  if (customer.documentType === '0') {
    // Clientes varios (00000000) o documento tributario de un no domiciliado (exportación).
    return /^0+$/.test(customer.documentNumber) ? 'Sin documento' : `DOC. NO DOMICILIADO ${customer.documentNumber}`;
  }
  const label = IDENTITY_LABELS[customer.documentType] ?? customer.documentType;
  return `${label} ${customer.documentNumber}`;
}

export class CpePrintService {
  async render(cpe: PrintableCpe, format: PrintFormat, options?: PrintOptions): Promise<Buffer> {
    const validation = validateAndSanitizeCpe(cpe);
    if (!validation.isValid) throw new CpeValidationError(validation.errors, validation.warnings);
    // Siempre generar desde la copia normalizada, sin mutar el comprobante de origen.
    cpe = validation.sanitizedCpe;
    const merged = mergeBranding(cpe, options);
    const { sanitized } = validateAndSanitizeBranding(merged, cpe.issuer);

    const qr = await QRCode.toBuffer(buildSunatQrPayload(cpe), {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 280,
    });

    const watermark = options?.watermark?.trim() || undefined;
    return format === 'a4'
      ? this.renderA4(cpe, qr, sanitized, watermark)
      : this.renderTicket(cpe, qr, sanitized, watermark);
  }

  private renderA4(
    cpe: PrintableCpe,
    qr: Buffer,
    branding: SanitizedBranding,
    watermark?: string
  ): Promise<Buffer> {
    const primaryColor = branding.primaryColor;
    return this.toBuffer(
      new PDFDocument({
        size: 'A4',
        margins: { top: 34, bottom: 34, left: A4_LEFT, right: A4_RIGHT },
        autoFirstPage: true,
      }) as PdfDoc,
      watermark,
      (doc) => {
        let y = 34;
        this.drawA4Header(doc, cpe, branding, primaryColor, y);
        y += 108;
        y = this.drawA4Customer(doc, cpe, primaryColor, y);
        y += 14;
        y = this.drawA4Items(doc, cpe, primaryColor, y);
        y = this.ensureSpace(doc, y, 145);
        y = this.drawA4Totals(doc, cpe, primaryColor, y) + 16;

        // Factura al crédito: monto neto pendiente y cuotas
        if (cpe.credit) {
          y = this.ensureSpace(doc, y, 40);
          y = this.drawA4Credit(doc, cpe, primaryColor, y);
          y += 10;
        }

        // Cuentas bancarias comerciales (si están configuradas)
        if (branding.bankAccounts && branding.bankAccounts.length > 0) {
          y = this.ensureSpace(doc, y, 45);
          y = this.drawA4BankAccounts(doc, branding, primaryColor, y);
          y += 10;
        }

        y = this.ensureSpace(doc, y, 120);
        this.drawQrAndHash(doc, cpe, qr, primaryColor, A4_LEFT, y, 86, A4_CONTENT - 100);

        // Pie comercial o garantía
        let footerText = 'Representación impresa del comprobante electrónico. Verifique su validez en los canales oficiales de SUNAT.';
        if (branding.commercialFooter) {
          footerText = `${branding.commercialFooter}\n${footerText}`;
        }
        doc
          .font('Helvetica')
          .fontSize(7)
          .fillColor(MUTED)
          .text(footerText, A4_LEFT, y + 98, { width: A4_CONTENT, align: 'center' });
      }
    );
  }

  private drawA4Header(
    doc: PdfDoc,
    cpe: PrintableCpe,
    branding: SanitizedBranding,
    primaryColor: string,
    y: number
  ): void {
    let textLeft = A4_LEFT;
    let maxTextWidth = 310;

    // Dibujar logo validado si existe
    if (branding.logo) {
      try {
        const [fitW, fitH] = branding.logoFit;
        doc.image(branding.logo, A4_LEFT, y, { fit: [fitW, fitH] });
        textLeft = A4_LEFT + fitW + 12;
        maxTextWidth = 350 - textLeft;
      } catch {
        // En caso de que PDFKit no pueda decodificar la imagen, no frenar el render
      }
    }

    // Nombre y razón social
    const displayName = branding.tradeName || branding.legalName;
    doc.font('Helvetica-Bold').fontSize(11).fillColor(primaryColor).text(displayName, textLeft, y, { width: maxTextWidth });
    let textY = y + 15;

    if (branding.tradeName && branding.tradeName !== branding.legalName) {
      doc.font('Helvetica').fontSize(7.5).fillColor(INK).text(branding.legalName, textLeft, textY, { width: maxTextWidth });
      textY += 10;
    }

    if (branding.slogan) {
      doc.font('Helvetica-Oblique').fontSize(7).fillColor(MUTED).text(`"${branding.slogan}"`, textLeft, textY, { width: maxTextWidth });
      textY += 10;
    }

    // Domicilio fiscal siempre; la dirección comercial (local o tienda) va aparte si es distinta.
    for (const line of addressLines(cpe.issuer.address, branding.commercialAddress)) {
      doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(line, textLeft, textY, { width: maxTextWidth });
      textY += doc.heightOfString(line, { width: maxTextWidth }) + 1.5;
    }

    // Datos de contacto comercial
    const contactParts: string[] = [];
    if (branding.phone) contactParts.push(`Tel: ${branding.phone}`);
    if (branding.whatsapp) contactParts.push(`WhatsApp: ${branding.whatsapp}`);
    if (contactParts.length) {
      doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(contactParts.join('  |  '), textLeft, textY, { width: maxTextWidth });
      textY += 9;
    }

    const webParts: string[] = [];
    if (branding.email) webParts.push(branding.email);
    if (branding.website) webParts.push(branding.website);
    if (branding.socialMedia) webParts.push(branding.socialMedia);
    if (webParts.length) {
      doc.font('Helvetica').fontSize(7).fillColor(primaryColor).text(webParts.join('  |  '), textLeft, textY, { width: maxTextWidth });
    }

    // Recuadro RUC y Comprobante
    const bx = 367, by = y, bw = 190, bh = 80;
    doc.lineWidth(1.3).strokeColor(primaryColor).rect(bx, by, bw, bh).stroke();
    doc.rect(bx, by + 24, bw, 25).fill(PALE);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(`R.U.C. ${cpe.issuer.ruc}`, bx + 5, by + 7, { width: bw - 10, align: 'center' });
    doc.font('Helvetica-Bold').fontSize(9).fillColor(primaryColor).text(documentTypeLabel(cpe.type), bx + 5, by + 31, { width: bw - 10, align: 'center' });
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(`${cpe.series}-${cpe.number}`, bx + 5, by + 56, { width: bw - 10, align: 'center' });
  }

  private drawA4Customer(doc: PdfDoc, cpe: PrintableCpe, primaryColor: string, y: number): number {
    const rows: Array<[string, string]> = [
      ['Señor(es):', cpe.customer.name],
      ['Documento:', customerDocument(cpe.customer)],
      ['Dirección:', cpe.customer.address || 'No consignada'],
      ['Emisión / moneda:', `${cpe.issueDate}${cpe.issueTime ? ` ${cpe.issueTime}` : ''} / ${cpe.totals.currency}`],
    ];
    const payment = [paymentMethodLabel(cpe.paymentMethod), cpe.dueDate && `vence ${cpe.dueDate}`].filter(Boolean).join('  |  ');
    if (payment) rows.push(['Forma de pago:', payment]);
    const h = 26 + rows.length * 13;
    doc.lineWidth(0.7).strokeColor(LINE).rect(A4_LEFT, y, A4_CONTENT, h).stroke();
    doc.font('Helvetica-Bold').fontSize(8).fillColor(primaryColor).text('DATOS DEL CLIENTE', A4_LEFT + 8, y + 7);
    rows.forEach(([label, value], index) => {
      const ry = y + 22 + index * 13;
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(INK).text(label, A4_LEFT + 8, ry, { width: 105 });
      doc.font('Helvetica').fontSize(7.5).fillColor(INK).text(value, A4_LEFT + 114, ry, { width: A4_CONTENT - 125 });
    });
    if (cpe.type === '07' && cpe.modifiedDocument) {
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(primaryColor).text(
        `Comprobante afectado: ${cpe.modifiedDocument.documentType} ${cpe.modifiedDocument.series}-${cpe.modifiedDocument.number}`,
        A4_LEFT,
        y + h + 4,
        { width: A4_CONTENT }
      );
      doc.font('Helvetica').fontSize(7).fillColor(INK).text(
        `Motivo: ${cpe.modifiedDocument.reasonCode} - ${cpe.modifiedDocument.reasonDescription}`,
        A4_LEFT,
        y + h + 15,
        { width: A4_CONTENT }
      );
      return y + h + 34;
    }
    return y + h + 13;
  }

  private drawA4Items(doc: PdfDoc, cpe: PrintableCpe, primaryColor: string, startY: number): number {
    const widths = [44, 42, 226, 72, 78, 57];
    const xs = [A4_LEFT];
    for (const w of widths.slice(0, -1)) xs.push(xs[xs.length - 1] + w);
    const headers = ['CANT.', 'U.M.', 'DESCRIPCIÓN', 'V. UNIT.', 'SUBTOTAL', 'TOTAL'];
    let y = startY;
    const drawHeader = () => {
      doc.rect(A4_LEFT, y, A4_CONTENT, 20).fill(primaryColor);
      headers.forEach((h, i) =>
        doc.font('Helvetica-Bold').fontSize(7).fillColor('#FFFFFF').text(h, xs[i] + 3, y + 6, {
          width: widths[i] - 6,
          align: i < 3 ? 'left' : 'right',
        })
      );
      y += 24;
    };
    drawHeader();
    for (const item of cpe.lines) {
      const description = lineDescription(item);
      const descHeight = doc.font('Helvetica').fontSize(7.5).heightOfString(description, { width: widths[2] - 8 });
      const rowHeight = Math.max(19, descHeight + 8);
      if (y + rowHeight > 760) {
        doc.addPage();
        y = 36;
        drawHeader();
      }
      doc.font('Helvetica').fontSize(7.5).fillColor(INK);
      const vals = [
        item.quantity.toString(),
        item.unitCode,
        description,
        money(item.unitPrice),
        money(item.lineExtensionAmount),
        money(item.totalAmount),
      ];
      vals.forEach((v, i) =>
        doc.text(v, xs[i] + 3, y + 4, {
          width: widths[i] - 6,
          align: i < 3 ? 'left' : 'right',
          height: rowHeight - 4,
        })
      );
      doc.moveTo(A4_LEFT, y + rowHeight).lineTo(A4_LEFT + A4_CONTENT, y + rowHeight).lineWidth(0.5).strokeColor(LINE).stroke();
      y += rowHeight;
    }
    return y + 12;
  }

  /** Devuelve la altura donde termina el bloque de totales. */
  private drawA4Totals(doc: PdfDoc, cpe: PrintableCpe, primaryColor: string, y: number): number {
    if (cpe.totals.amountInWords) {
      doc.rect(A4_LEFT, y, A4_CONTENT, 24).fill(PALE);
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(INK).text(amountInWordsLine(cpe.totals.amountInWords), A4_LEFT + 7, y + 8, {
        width: A4_CONTENT - 14,
      });
      y += 32;
    }
    if (cpe.totals.free > 0) {
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(INK).text(FREE_TRANSFER_PRINT_LEGEND, A4_LEFT, y, { width: A4_CONTENT });
      y += 14;
    }
    const labels: Array<[string, number]> = [
      ['Operación gravada', cpe.totals.taxable],
      ['Operación exonerada', cpe.totals.exempt],
      ['Operación inafecta', cpe.totals.unaffected],
      ...((cpe.totals.export ?? 0) > 0 ? [['Operación de exportación', cpe.totals.export ?? 0] as [string, number]] : []),
      ['Operación gratuita', cpe.totals.free],
      ['IGV', cpe.totals.igv],
    ];
    const x = A4_LEFT + A4_CONTENT - 205;
    labels.forEach(([label, amount]) => {
      doc.font('Helvetica').fontSize(8).fillColor(INK).text(`${label}:`, x, y, { width: 125, align: 'right' });
      doc.text(money(amount, cpe.totals.currency), x + 132, y, { width: 73, align: 'right' });
      y += 13;
    });
    doc.moveTo(x, y).lineTo(x + 205, y).lineWidth(1).strokeColor(primaryColor).stroke();
    y += 5;
    doc.font('Helvetica-Bold').fontSize(9).fillColor(primaryColor).text('IMPORTE TOTAL:', x, y, { width: 125, align: 'right' });
    doc.text(money(cpe.totals.total, cpe.totals.currency), x + 132, y, { width: 73, align: 'right' });
    return y + 12;
  }

  /** Recuadro de forma de pago al crédito: monto neto pendiente y cuotas en tres columnas. */
  private drawA4Credit(doc: PdfDoc, cpe: PrintableCpe, primaryColor: string, y: number): number {
    const credit = cpe.credit!;
    const currency = cpe.totals.currency;
    const perRow = 3;
    const colW = (A4_CONTENT - 16) / perRow;
    const rows = Math.ceil(credit.installments.length / perRow);
    const boxH = 34 + rows * 12;
    if (y + boxH > 790) {
      doc.addPage();
      y = 36;
    }
    doc.lineWidth(0.6).strokeColor(LINE).rect(A4_LEFT, y, A4_CONTENT, boxH).stroke();
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(primaryColor).text('FORMA DE PAGO: CRÉDITO', A4_LEFT + 8, y + 6);
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(INK).text(
      `Monto neto pendiente de pago: ${money(credit.pendingAmount, currency)}`,
      A4_LEFT + 8,
      y + 6,
      { width: A4_CONTENT - 16, align: 'right' }
    );
    credit.installments.forEach((cuota, index) => {
      const cx = A4_LEFT + 8 + (index % perRow) * colW;
      const cy = y + 22 + Math.floor(index / perRow) * 12;
      doc.font('Helvetica').fontSize(7).fillColor(INK).text(
        `${printableInstallmentLabel(cuota.number)}  ·  vence ${cuota.dueDate}  ·  ${money(cuota.amount, currency)}`,
        cx,
        cy,
        { width: colW - 6 }
      );
    });
    return y + boxH;
  }

  private drawA4BankAccounts(
    doc: PdfDoc,
    branding: SanitizedBranding,
    primaryColor: string,
    y: number
  ): number {
    const accounts = branding.bankAccounts;
    if (!accounts.length) return y;

    const boxH = 20 + accounts.length * 13;
    doc.lineWidth(0.6).strokeColor(LINE).rect(A4_LEFT, y, A4_CONTENT, boxH).stroke();
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(primaryColor).text('CUENTAS BANCARIAS COMERCIALES', A4_LEFT + 8, y + 5);

    accounts.forEach((acc, i) => {
      const rowY = y + 17 + i * 13;
      const desc = `${acc.bank} (${acc.currency})${acc.accountType ? ` - ${acc.accountType}` : ''}: Cta. ${acc.accountNumber}${acc.cci ? ` | CCI: ${acc.cci}` : ''}`;
      doc.font('Helvetica').fontSize(7).fillColor(INK).text(desc, A4_LEFT + 8, rowY, { width: A4_CONTENT - 16 });
    });

    return y + boxH;
  }

  private drawQrAndHash(
    doc: PdfDoc,
    cpe: PrintableCpe,
    qr: Buffer,
    primaryColor: string,
    x: number,
    y: number,
    qrSize: number,
    textWidth: number
  ): void {
    doc.image(qr, x, y, { width: qrSize, height: qrSize });
    const tx = x + qrSize + 12;
    doc.font('Helvetica-Bold').fontSize(8).fillColor(primaryColor).text('Hash CPE', tx, y + 3);
    doc.font('Courier').fontSize(7).fillColor(INK).text(cpe.hashCpe, tx, y + 17, { width: textWidth, lineBreak: true });
    doc.font('Helvetica').fontSize(7).fillColor(MUTED).text('Escanee el código QR para consultar los datos del comprobante.', tx, y + 43, { width: textWidth });
  }

  private renderTicket(
    cpe: PrintableCpe,
    qr: Buffer,
    branding: SanitizedBranding,
    watermark?: string
  ): Promise<Buffer> {
    const width = 226.77; // 80 mm in points
    const accountsCount = branding.bankAccounts.length;
    const creditHeight = cpe.credit ? 44 + cpe.credit.installments.length * 11 : 0;
    // Encabezado y pie variables: domicilio fiscal, dirección comercial, eslogan y pie comercial.
    const wrapped = (text: string | undefined, perLine: number, lineHeight: number) =>
      text ? text.split('\n').reduce((sum, part) => sum + Math.max(1, Math.ceil(part.length / perLine)), 0) * lineHeight : 0;
    const headerHeight =
      wrapped(cpe.issuer.address, 42, 10) +
      wrapped(branding.commercialAddress ? `Dirección comercial: ${branding.commercialAddress}` : undefined, 42, 10) +
      (branding.slogan ? 12 : 0) +
      wrapped(branding.commercialFooter, 48, 9);
    const baseHeight = 420 + (branding.logo ? 45 : 0) + (accountsCount * 18) + creditHeight + headerHeight;
    const estimatedHeight = Math.max(
      baseHeight,
      baseHeight + cpe.lines.reduce((sum, line) => sum + 39 + Math.ceil(line.description.length / 28) * 9, 0)
    );

    return this.toBuffer(
      new PDFDocument({
        size: [width, estimatedHeight],
        margins: { top: 12, bottom: 12, left: 10, right: 10 },
      }) as PdfDoc,
      watermark,
      (doc) => {
        const left = 10, content = width - 20;
        let y = 14;

        const centered = (text: string, size = 8, bold = false, color = INK) => {
          doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color).text(text, left, y, { width: content, align: 'center' });
          y += size + 5;
        };
        const rule = () => {
          doc.moveTo(left, y).lineTo(width - left, y).dash(2, { space: 2 }).lineWidth(0.6).strokeColor(MUTED).stroke().undash();
          y += 9;
        };

        // Logo centrado en el ticket
        if (branding.logo) {
          try {
            const ticketFit = sanitizeLogoFit(branding.logoFit, DEFAULT_TICKET_LOGO_FIT);
            const logoW = Math.min(ticketFit[0], 120);
            const logoH = Math.min(ticketFit[1], 50);
            doc.image(branding.logo, (width - logoW) / 2, y, { fit: [logoW, logoH], align: 'center' });
            y += logoH + 4;
          } catch {
            // bypass logo failure
          }
        }

        const trade = branding.tradeName || cpe.issuer.tradeName;
        if (trade) {
          centered(trade, 9.5, true);
          centered(cpe.issuer.legalName, 7.5);
        } else {
          centered(cpe.issuer.legalName, 9, true);
        }

        if (branding.slogan) {
          centered(`"${branding.slogan}"`, 7, false, MUTED);
        }

        centered(`R.U.C. ${cpe.issuer.ruc}`, 8);
        for (const line of addressLines(cpe.issuer.address, branding.commercialAddress)) {
          doc.font('Helvetica').fontSize(7).fillColor(INK).text(line, left, y, { width: content, align: 'center' });
          y += doc.heightOfString(line, { width: content }) + 3;
        }

        const contactLine = [branding.phone, branding.whatsapp && `Wsp: ${branding.whatsapp}`].filter(Boolean).join(' | ');
        if (contactLine) centered(contactLine, 7);
        if (branding.website) centered(branding.website, 7, false, MUTED);

        rule();
        centered(documentTypeLabel(cpe.type), 9, true);
        centered(`${cpe.series}-${cpe.number}`, 10, true);
        rule();

        const leftLine = (label: string, value: string) => {
          doc.font('Helvetica-Bold').fontSize(7).fillColor(INK).text(label, left, y, { width: 62 });
          doc.font('Helvetica').fontSize(7).text(value, left + 62, y, { width: content - 62 });
          y += Math.max(11, doc.heightOfString(value, { width: content - 62 }) + 3);
        };

        leftLine('FECHA:', `${cpe.issueDate}${cpe.issueTime ? ` ${cpe.issueTime}` : ''}`);
        leftLine('CLIENTE:', cpe.customer.name);
        leftLine('DOC.:', customerDocument(cpe.customer));
        if (cpe.customer.address) leftLine('DIRECCIÓN:', cpe.customer.address);
        if (cpe.type === '07' && cpe.modifiedDocument) {
          leftLine('AFECTA:', `${cpe.modifiedDocument.documentType} ${cpe.modifiedDocument.series}-${cpe.modifiedDocument.number}`);
          leftLine('MOTIVO:', `${cpe.modifiedDocument.reasonCode} - ${cpe.modifiedDocument.reasonDescription}`);
        }
        leftLine('MONEDA:', cpe.totals.currency);
        if (cpe.paymentMethod) leftLine('PAGO:', paymentMethodLabel(cpe.paymentMethod)!);
        rule();

        for (const item of cpe.lines) {
          const description = lineDescription(item);
          doc.font('Helvetica').fontSize(7).fillColor(INK).text(description, left, y, { width: content });
          y += doc.heightOfString(description, { width: content }) + 3;
          doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(`${item.quantity} ${item.unitCode} x ${money(item.unitPrice, cpe.totals.currency)}`, left, y, { width: content - 70 });
          doc.font('Helvetica-Bold').fontSize(7).fillColor(INK).text(money(item.totalAmount, cpe.totals.currency), left + content - 70, y, { width: 70, align: 'right' });
          y += 12;
        }
        rule();

        const totalLine = (label: string, value: number, bold = false) => {
          doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 8 : 7).fillColor(INK).text(label, left, y, { width: content - 78 });
          doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 8 : 7).text(money(value, cpe.totals.currency), left + content - 78, y, { width: 78, align: 'right' });
          y += bold ? 14 : 11;
        };

        totalLine('Op. gravada', cpe.totals.taxable);
        totalLine('Op. exonerada', cpe.totals.exempt);
        totalLine('Op. inafecta', cpe.totals.unaffected);
        if ((cpe.totals.export ?? 0) > 0) totalLine('Op. exportación', cpe.totals.export ?? 0);
        if (cpe.totals.free > 0) totalLine('Op. gratuita', cpe.totals.free);
        totalLine('IGV', cpe.totals.igv);
        totalLine('TOTAL A PAGAR', cpe.totals.total, true);

        if (cpe.totals.amountInWords) {
          y += 2;
          centered(amountInWordsLine(cpe.totals.amountInWords), 6.5);
        }
        if (cpe.totals.free > 0) {
          y += 2;
          centered(FREE_TRANSFER_PRINT_LEGEND, 6.5, true);
        }

        // Factura al crédito: monto neto pendiente y cuotas
        if (cpe.credit) {
          rule();
          centered('FORMA DE PAGO: CRÉDITO', 7.5, true);
          totalLine('Monto neto pendiente', cpe.credit.pendingAmount, true);
          for (const cuota of cpe.credit.installments) {
            doc.font('Helvetica').fontSize(7).fillColor(INK).text(`${printableInstallmentLabel(cuota.number)}  vence ${cuota.dueDate}`, left, y, { width: content - 78 });
            doc.text(money(cuota.amount, cpe.totals.currency), left + content - 78, y, { width: 78, align: 'right' });
            y += 11;
          }
        }

        // Cuentas bancarias comerciales en ticket
        if (branding.bankAccounts && branding.bankAccounts.length > 0) {
          rule();
          centered('CUENTAS BANCARIAS', 7, true);
          branding.bankAccounts.forEach((acc) => {
            const accLine = `${acc.bank}: ${acc.accountNumber}${acc.cci ? ` (CCI: ${acc.cci})` : ''}`;
            centered(accLine, 6.5);
          });
        }

        rule();
        const qrSize = 92;
        doc.image(qr, (width - qrSize) / 2, y, { width: qrSize, height: qrSize });
        y += qrSize + 5;

        doc.font('Helvetica-Bold').fontSize(6.5).fillColor(INK).text('HASH CPE', left, y, { width: content, align: 'center' });
        y += 9;
        doc.font('Courier').fontSize(6).fillColor(INK).text(cpe.hashCpe, left, y, { width: content, align: 'center' });
        y += 13;

        if (branding.commercialFooter) {
          centered(branding.commercialFooter, 6.5, false, INK);
        }

        centered('Representación impresa del comprobante electrónico', 6.5);
        centered('Consulte su validez en los canales oficiales de SUNAT', 6.5);
      }
    );
  }

  private ensureSpace(doc: PdfDoc, y: number, needed: number): number {
    if (y + needed > 790) {
      doc.addPage();
      return 36;
    }
    return y;
  }

  private toBuffer(doc: PdfDoc, watermark: string | undefined, draw: (doc: PdfDoc) => void): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      try {
        if (watermark) {
          drawWatermark(doc, watermark);
          doc.on('pageAdded', () => drawWatermark(doc, watermark));
        }
        draw(doc);
        doc.end();
      } catch (error) {
        reject(error);
      }
    });
  }
}
