import JSZip from 'jszip';

export type FakeOutcome = 'accept' | 'observe' | 'reject' | 'pending' | 'send-fault' | 'network';

export interface FakeCall {
  operation: 'sendSummary' | 'getStatus';
  fileName?: string;
  ticket?: string;
  username?: string;
  xml?: string;
}

function cdrXml(referenceId: string, code: string, description: string, notes: string[] = []): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ar:ApplicationResponse xmlns:ar="urn:oasis:names:specification:ubl:schema:xsd:ApplicationResponse-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>2.0</cbc:UBLVersionID>
  <cbc:CustomizationID>1.0</cbc:CustomizationID>
  <cbc:ID>R-${referenceId}</cbc:ID>
  <cbc:IssueDate>2026-12-05</cbc:IssueDate>
  <cbc:IssueTime>10:00:00</cbc:IssueTime>
  ${notes.map((note) => `<cbc:Note>${note}</cbc:Note>`).join('')}
  <cac:DocumentResponse>
    <cac:Response>
      <cbc:ReferenceID>${referenceId}</cbc:ReferenceID>
      <cbc:ResponseCode>${code}</cbc:ResponseCode>
      <cbc:Description>${description}</cbc:Description>
    </cac:Response>
  </cac:DocumentResponse>
</ar:ApplicationResponse>`;
}

const envelope = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Body>${body}</soap-env:Body></soap-env:Envelope>`;

/** SUNAT simulada para sendSummary/getStatus: nunca sale a la red. */
export class FakeSunat {
  outcome: FakeOutcome = 'accept';
  calls: FakeCall[] = [];
  private tickets = new Map<string, { fileName: string; identifier: string }>();
  private next = 1700000000001;

  readonly fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = String(init?.body ?? '');
    const username = body.match(/<wsse:Username>([^<]*)</)?.[1];
    if (this.outcome === 'network') throw new Error('ECONNRESET');
    if (body.includes('<ser:sendSummary>')) {
      const fileName = body.match(/<fileName>([^<]*)</)![1];
      const content = body.match(/<contentFile>([^<]*)</)![1];
      const zip = await JSZip.loadAsync(Buffer.from(content, 'base64'));
      const xml = await zip.file(fileName.replace(/\.zip$/, '.xml'))!.async('string');
      this.calls.push({ operation: 'sendSummary', fileName, username, xml });
      if (this.outcome === 'send-fault') {
        return new Response(envelope('<soap-env:Fault><faultcode>soap-env:Client.0151</faultcode><faultstring>El nombre del archivo ZIP es incorrecto</faultstring></soap-env:Fault>'), { status: 500 });
      }
      const ticket = String(this.next++);
      this.tickets.set(ticket, { fileName, identifier: fileName.replace(/^\d{11}-/, '').replace(/\.zip$/, '') });
      return new Response(envelope(`<br:sendSummaryResponse xmlns:br="http://service.sunat.gob.pe"><ticket>${ticket}</ticket></br:sendSummaryResponse>`), { status: 200 });
    }
    if (body.includes('<ser:getStatus>')) {
      const ticket = body.match(/<ticket>([^<]*)</)![1];
      this.calls.push({ operation: 'getStatus', ticket, username });
      const known = this.tickets.get(ticket);
      if (!known) {
        return new Response(envelope('<soap-env:Fault><faultcode>soap-env:Client.0127</faultcode><faultstring>El ticket no le pertenece al usuario</faultstring></soap-env:Fault>'), { status: 500 });
      }
      if (this.outcome === 'pending') {
        return new Response(envelope('<br:getStatusResponse xmlns:br="http://service.sunat.gob.pe"><status><statusCode>98</statusCode></status></br:getStatusResponse>'), { status: 200 });
      }
      const [code, statusCode, description, notes] =
        this.outcome === 'reject'
          ? ['2282', '99', 'Existe documento ya informado anteriormente', []]
          : this.outcome === 'observe'
            ? ['0', '0', `El Resumen ${known.identifier}, ha sido aceptado`, ['4000 - Observación de prueba']]
            : ['0', '0', `El Resumen ${known.identifier}, ha sido aceptado`, []];
      const zip = new JSZip();
      zip.file(`R-${known.fileName.replace(/\.zip$/, '.xml')}`, cdrXml(known.identifier, code, description, notes as string[]));
      const content = (await zip.generateAsync({ type: 'nodebuffer' })).toString('base64');
      return new Response(
        envelope(`<br:getStatusResponse xmlns:br="http://service.sunat.gob.pe"><status><content>${content}</content><statusCode>${statusCode}</statusCode></status></br:getStatusResponse>`),
        { status: 200 },
      );
    }
    return new Response('desconocido', { status: 400 });
  }) as unknown as typeof fetch;
}
