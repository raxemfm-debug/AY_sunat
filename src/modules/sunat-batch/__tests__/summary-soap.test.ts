import { describe, expect, it } from 'vitest';
import { SunatSoapClient } from '../../sunat-soap/sunat-soap-client.js';
import { buildGetStatusEnvelope, buildSendSummaryEnvelope, extractStatusResponse, extractTicket } from '../../sunat-soap/soap-envelope.js';
import { zipBatchXml } from '../sunat-batch.service.js';
import { FakeSunat } from './fake-sunat.js';

const credentials = { ruc: '10445533811', username: 'USUARIO1', password: 'cl<ve' };

describe('SOAP sendSummary / getStatus', () => {
  it('arma los sobres con WS-Security y escapa la clave', () => {
    const send = buildSendSummaryEnvelope(credentials, '10445533811-RC-20261205-1.zip', 'UEsD\nBBQ=');
    expect(send).toContain('<ser:sendSummary><fileName>10445533811-RC-20261205-1.zip</fileName><contentFile>UEsDBBQ=</contentFile>');
    expect(send).toContain('<wsse:Username>10445533811USUARIO1</wsse:Username>');
    expect(send).toContain('cl&lt;ve');
    expect(buildGetStatusEnvelope(credentials, ' 123 ')).toContain('<ser:getStatus><ticket>123</ticket></ser:getStatus>');
  });

  it('lee ticket y statusCode con cualquier prefijo de espacio de nombres', () => {
    expect(extractTicket('<ns2:sendSummaryResponse><ticket>1700000000001</ticket></ns2:sendSummaryResponse>')).toBe('1700000000001');
    expect(extractTicket('<x><ticket>a b</ticket></x>')).toBeNull();
    expect(extractStatusResponse('<status><statusCode>98</statusCode></status>')).toEqual({ statusCode: '98', contentBase64: null });
    expect(extractStatusResponse('<a/>')).toBeNull();
  });

  it('envía, recibe ticket y obtiene la CDR aceptada', async () => {
    const sunat = new FakeSunat();
    const client = new SunatSoapClient({ credentials, fetchFn: sunat.fetch });
    const { fileName, zip } = await zipBatchXml('10445533811', 'RC-20261205-1', '<SummaryDocuments/>');
    const sent = await client.sendSummaryZip(fileName, zip);
    expect(sent).toMatchObject({ status: 'TICKET', ticket: '1700000000001' });
    const status = await client.getStatus(sent.ticket!);
    expect(status.status).toBe('ACCEPTED');
    expect(status.statusCode).toBe('0');
    expect(status.cdr?.referenceId).toBe('RC-20261205-1');
  });

  it('distingue en proceso, rechazo, observaciones, Fault y error de red', async () => {
    const sunat = new FakeSunat();
    const client = new SunatSoapClient({ credentials, fetchFn: sunat.fetch });
    const { fileName, zip } = await zipBatchXml('10445533811', 'RA-20261205-1', '<VoidedDocuments/>');
    const { ticket } = await client.sendSummaryZip(fileName, zip);
    sunat.outcome = 'pending';
    expect((await client.getStatus(ticket!)).status).toBe('IN_PROCESS');
    sunat.outcome = 'reject';
    const rejected = await client.getStatus(ticket!);
    expect(rejected).toMatchObject({ status: 'REJECTED', statusCode: '99' });
    expect(rejected.cdr?.responseCode).toBe('2282');
    sunat.outcome = 'observe';
    expect((await client.getStatus(ticket!)).status).toBe('ACCEPTED_WITH_OBSERVATIONS');
    sunat.outcome = 'accept';
    const unknown = await client.getStatus('999');
    expect(unknown.status).toBe('SOAP_FAULT');
    expect(unknown.fault?.sunatErrorCode).toBe('0127');
    sunat.outcome = 'send-fault';
    expect((await client.sendSummaryZip(fileName, zip)).status).toBe('SOAP_FAULT');
    sunat.outcome = 'network';
    expect((await client.sendSummaryZip(fileName, zip)).status).toBe('NETWORK_ERROR');
  });
});
