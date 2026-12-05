import { describe, expect, it } from 'vitest';
import {
  classifySunatCode,
  DEFAULT_RETRY_POLICY,
  isTransientHttp,
  normalizeSunatCode,
  pollDelayMs,
  retryDelayMs,
} from '../retry-policy.js';

describe('política de reintentos SUNAT', () => {
  it('normaliza los códigos que vienen en el faultcode', () => {
    expect(normalizeSunatCode('soap-env:Client.0130')).toBe('0130');
    expect(normalizeSunatCode('130')).toBe('0130');
    expect(normalizeSunatCode('env:Server')).toBeUndefined();
    expect(normalizeSunatCode(undefined)).toBeUndefined();
  });

  it('reintenta cuando SUNAT no puede responder y no reintenta lo que hay que corregir', () => {
    for (const code of ['0100', '0109', '0130', '0138', '0200', '0307', undefined]) {
      expect(classifySunatCode(code), String(code)).toBe('TRANSIENT');
    }
    for (const code of ['0102', '0111', '0151', '0154', '0402', '1032', '1033']) {
      expect(classifySunatCode(code), code).toBe('NEEDS_ATTENTION');
    }
    for (const code of ['2017', '2800', '3999']) {
      expect(classifySunatCode(code), code).toBe('REJECTED');
    }
  });

  it('trata como temporales la red caída, 408, 429 y 5xx', () => {
    expect([0, 408, 429, 500, 503].every(isTransientHttp)).toBe(true);
    expect([200, 400, 401, 404].some(isTransientHttp)).toBe(false);
  });

  it('duplica la espera hasta el tope y aplica la variación aleatoria', () => {
    const middle = () => 0.5;
    expect([1, 2, 3, 4].map((n) => retryDelayMs(n, DEFAULT_RETRY_POLICY, middle))).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(retryDelayMs(20, DEFAULT_RETRY_POLICY, middle)).toBe(DEFAULT_RETRY_POLICY.maxDelayMs);
    expect(retryDelayMs(1, DEFAULT_RETRY_POLICY, () => 0)).toBe(24_000);
    expect(retryDelayMs(1, DEFAULT_RETRY_POLICY, () => 1)).toBe(36_000);
  });

  it('espacia las consultas de ticket ×1,5 hasta el tope', () => {
    const middle = () => 0.5;
    expect([0, 1, 2].map((n) => pollDelayMs(n, DEFAULT_RETRY_POLICY, middle))).toEqual([15_000, 22_500, 33_750]);
    expect(pollDelayMs(50, DEFAULT_RETRY_POLICY, middle)).toBe(DEFAULT_RETRY_POLICY.pollMaxDelayMs);
  });
});
