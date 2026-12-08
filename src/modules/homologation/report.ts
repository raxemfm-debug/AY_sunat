import type { HomologationReport } from './types.js';

const ICON: Record<string, string> = { ACEPTADO: 'OK', OBSERVADO: 'OBS', RECHAZADO: 'RECHAZO', ERROR: 'ERROR' };

function cell(value: string | undefined): string {
  return (value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/** Informe legible del set de pruebas, para guardar junto a los XML y CDR. */
export function formatHomologationReport(report: HomologationReport): string {
  const s = report.summary;
  const lines = [
    `# Pruebas en SUNAT beta: RUC ${report.ruc}`,
    '',
    `- Servicio: ${report.endpoint}`,
    `- Inicio: ${report.startedAt}`,
    `- Fin: ${report.finishedAt}`,
    `- Resultado: ${report.passed ? 'sin rechazos ni errores' : 'hay casos por corregir'} (aceptados ${s.ACEPTADO}, observados ${s.OBSERVADO}, rechazados ${s.RECHAZADO}, errores ${s.ERROR} de ${s.total})`,
    '',
    '| Caso | Documento | Resultado | Código | Mensaje SUNAT |',
    '| --- | --- | --- | --- | --- |',
    ...report.results.map((r) => `| ${cell(r.title)} | ${cell(r.document)} | ${ICON[r.outcome]} | ${cell(r.code)} | ${cell([r.message, ...r.notes].join(' · '))} |`),
    '',
    'El servicio beta valida estructura y reglas del XML con el usuario genérico MODDATOS. No reemplaza el alta en producción:',
    'afiliación al SEE - Del Contribuyente, certificado digital comunicado a SUNAT y usuario secundario SOL.',
    '',
  ];
  return lines.join('\n');
}
