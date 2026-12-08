import type { SoapFaultDetail, SunatCredentials } from './types.js';

export const SUNAT_ENDPOINTS = {
  beta: 'https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService',
  // Rutas publicadas por SUNAT: https://orientacion.sunat.gob.pe/01-servicios-web-disponibles
  production: 'https://e-factura.sunat.gob.pe/ol-ti-itcpfegem/billService',
} as const;

/**
 * Escapa caracteres especiales XML para valores de texto.
 */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Construye el sobre SOAP 1.1 con WS-Security UsernameToken para la operación sendBill de SUNAT.
 */
export function buildSendBillEnvelope(
  credentials: SunatCredentials,
  fileName: string,
  contentFileBase64: string,
): string {
  const username = `${credentials.ruc.trim()}${credentials.username.trim()}`;
  const password = credentials.password;
  const cleanFileName = fileName.trim();
  const cleanContent = contentFileBase64.replace(/\s+/g, '');

  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
                  xmlns:ser="http://service.sunat.gob.pe"
                  xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
  <soapenv:Header>
    <wsse:Security>
      <wsse:UsernameToken>
        <wsse:Username>${escapeXml(username)}</wsse:Username>
        <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordText">${escapeXml(password)}</wsse:Password>
      </wsse:UsernameToken>
    </wsse:Security>
  </soapenv:Header>
  <soapenv:Body>
    <ser:sendBill>
      <fileName>${escapeXml(cleanFileName)}</fileName>
      <contentFile>${cleanContent}</contentFile>
    </ser:sendBill>
  </soapenv:Body>
</soapenv:Envelope>`.trim();
}

function securedEnvelope(credentials: SunatCredentials, body: string): string {
  const username = `${credentials.ruc.trim()}${credentials.username.trim()}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
                  xmlns:ser="http://service.sunat.gob.pe"
                  xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
  <soapenv:Header>
    <wsse:Security>
      <wsse:UsernameToken>
        <wsse:Username>${escapeXml(username)}</wsse:Username>
        <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordText">${escapeXml(credentials.password)}</wsse:Password>
      </wsse:UsernameToken>
    </wsse:Security>
  </soapenv:Header>
  <soapenv:Body>
    ${body}
  </soapenv:Body>
</soapenv:Envelope>`;
}

/**
 * Sobre SOAP para sendSummary (resumen diario RC y comunicación de baja RA). SUNAT responde con un ticket.
 */
export function buildSendSummaryEnvelope(credentials: SunatCredentials, fileName: string, contentFileBase64: string): string {
  return securedEnvelope(
    credentials,
    `<ser:sendSummary><fileName>${escapeXml(fileName.trim())}</fileName><contentFile>${contentFileBase64.replace(/\s+/g, '')}</contentFile></ser:sendSummary>`,
  );
}

/**
 * Sobre SOAP para getStatus: consulta el resultado de un ticket de sendSummary.
 */
export function buildGetStatusEnvelope(credentials: SunatCredentials, ticket: string): string {
  return securedEnvelope(credentials, `<ser:getStatus><ticket>${escapeXml(ticket.trim())}</ticket></ser:getStatus>`);
}

function innerText(xml: string, localName: string): string | null {
  const match = xml.match(new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${localName}>`));
  return match ? match[1].trim() : null;
}

/** Ticket devuelto por sendSummary. */
export function extractTicket(soapXml: string): string | null {
  const ticket = soapXml ? innerText(soapXml, 'ticket') : null;
  return ticket && /^[0-9A-Za-z-]{1,40}$/.test(ticket) ? ticket : null;
}

/** statusCode (0 procesado, 98 en proceso, 99 procesado con errores) y CDR (content) de getStatus. */
export function extractStatusResponse(soapXml: string): { statusCode: string; contentBase64: string | null } | null {
  if (!soapXml) return null;
  const statusCode = innerText(soapXml, 'statusCode');
  if (statusCode === null) return null;
  const content = innerText(soapXml, 'content');
  return { statusCode, contentBase64: content ? content.replace(/\s+/g, '') : null };
}

/**
 * Extrae la respuesta applicationResponse (ZIP de la CDR en Base64) del sobre SOAP devuelto por SUNAT.
 */
export function extractApplicationResponse(soapXml: string): string | null {
  if (!soapXml) return null;
  const match = soapXml.match(/<(?:[a-zA-Z0-9_-]+:)?applicationResponse>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?applicationResponse>/);
  if (!match) return null;
  return match[1].replace(/\s+/g, '');
}

/** Decodifica entidades XML (&#243;, &amp;, ...) que SUNAT deja en los mensajes de error. */
export function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[entity] ?? match;
  });
}

/**
 * Detecta y parsea un SOAP Fault en la respuesta XML devuelta por SUNAT.
 */
export function parseSoapFault(soapXml: string): SoapFaultDetail | null {
  if (!soapXml || !soapXml.includes('Fault')) return null;

  const faultCodeMatch = soapXml.match(/<(?:[a-zA-Z0-9_-]+:)?faultcode>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?faultcode>/);
  const faultStringMatch = soapXml.match(/<(?:[a-zA-Z0-9_-]+:)?faultstring>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?faultstring>/);
  const detailMatch = soapXml.match(/<(?:[a-zA-Z0-9_-]+:)?detail>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?detail>/);

  if (!faultCodeMatch && !faultStringMatch) return null;

  const faultCode = faultCodeMatch ? faultCodeMatch[1].trim() : 'UnknownFault';
  const faultString = faultStringMatch ? decodeXmlEntities(faultStringMatch[1].trim()) : 'Error en el servicio SOAP de SUNAT';
  const detail = detailMatch ? decodeXmlEntities(detailMatch[1].trim()) : undefined;

  const codeMatch = faultCode.match(/\.(\d+)$/) || faultString.match(/^(\d{4})\s*-/);
  const sunatErrorCode = codeMatch ? codeMatch[1] : undefined;

  return {
    faultCode,
    faultString,
    detail,
    sunatErrorCode,
  };
}
