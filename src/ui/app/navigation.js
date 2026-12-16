/**
 * Mapa de navegación de AYSunat. Cada pantalla declara el permiso que la habilita;
 * el menú solo muestra lo que el rol del usuario en la empresa activa permite.
 * La API vuelve a validar cada permiso: ocultar un enlace no reemplaza esa validación.
 */

/** @typedef {{ id: string, label: string, path: string, permission?: string, anyPermission?: string[], summary: string, planned: string[] }} NavItem */
/** @typedef {{ id: string, label: string, items: NavItem[] }} NavSection */

export const DEFAULT_PATH = "inicio";

/** @type {NavSection[]} */
export const NAV_SECTIONS = [
  {
    id: "general",
    label: "General",
    items: [
      {
        id: "inicio",
        label: "Inicio",
        path: "inicio",
        permission: "company:read",
        summary: "Resumen de la empresa activa.",
        planned: ["Ventas y compras del mes", "Comprobantes pendientes o rechazados por SUNAT", "Vencimiento del certificado digital"],
      },
    ],
  },
  {
    id: "ventas",
    label: "Ventas",
    items: [
      {
        id: "emitir",
        label: "Emitir comprobante",
        path: "ventas/emitir",
        permission: "cpe:emit",
        summary: "Factura, boleta o nota de crédito.",
        planned: ["Datos del cliente y tipo de operación", "Detalle con gravadas, exoneradas, inafectas, gratuitas y exportación", "Contado o crédito con cuotas", "Vista previa antes de emitir"],
      },
      {
        id: "comprobantes",
        label: "Comprobantes",
        path: "ventas/comprobantes",
        permission: "cpe:read",
        summary: "Comprobantes emitidos y su estado ante SUNAT.",
        planned: ["Búsqueda por fecha, serie, cliente y estado", "Descarga de PDF, ticket, XML y CDR", "Notas de crédito desde un comprobante"],
      },
      {
        id: "envios",
        label: "Envíos a SUNAT",
        path: "ventas/envios",
        permission: "cpe:read",
        summary: "Cola de envío, reintentos y tickets.",
        planned: ["Trabajos pendientes, en curso y fallidos", "Reintento manual", "Consulta de tickets"],
      },
      {
        id: "resumenes",
        label: "Resúmenes y bajas",
        path: "ventas/resumenes",
        permission: "cpe:read",
        summary: "Resumen diario de boletas (RC) y comunicaciones de baja (RA).",
        planned: ["Generar el resumen diario", "Comunicar bajas", "Estado y CDR de cada lote"],
      },
    ],
  },
  {
    id: "compras",
    label: "Compras",
    items: [
      {
        id: "registro-compras",
        label: "Registro de compras",
        path: "compras/registro",
        permission: "purchases:read",
        summary: "Comprobantes de proveedores y crédito fiscal.",
        planned: ["Registro con detección de duplicados", "Destino del crédito fiscal", "Proveedores"],
      },
      {
        id: "sire",
        label: "SIRE (RVIE / RCE)",
        path: "compras/sire",
        permission: "purchases:read",
        summary: "Archivos de reemplazo para SIRE.",
        planned: ["Exportar RVIE y RCE por período", "Revisión antes de descargar"],
      },
    ],
  },
  {
    id: "contabilidad",
    label: "Contabilidad",
    items: [
      {
        id: "libros",
        label: "Libros contables",
        path: "contabilidad/libros",
        permission: "accounting:read",
        summary: "Libro Diario, Mayor y Balance de Comprobación (PCGE).",
        planned: ["Asientos por período", "Mayor por cuenta", "Balance de Comprobación"],
      },
      {
        id: "cierre-mensual",
        label: "Cierre mensual",
        path: "contabilidad/cierre-mensual",
        permission: "accounting:close_period",
        summary: "Cierre y reapertura de períodos.",
        planned: ["Validación de asientos balanceados", "Cierre con snapshot", "Reapertura justificada"],
      },
      {
        id: "cierre-anual",
        label: "Cierre anual",
        path: "contabilidad/cierre-anual",
        permission: "accounting:annual_close",
        summary: "Asientos de cierre del ejercicio.",
        planned: ["Vista previa con cuentas, glosas, Debe y Haber", "Bloqueos por meses abiertos o asientos pendientes", "Confirmación del cierre"],
      },
    ],
  },
  {
    id: "reportes",
    label: "Reportes",
    items: [
      {
        id: "reportes",
        label: "Reportes y descargas",
        path: "reportes/descargas",
        anyPermission: ["cpe:read", "purchases:read", "accounting:read"],
        summary: "Ventas, compras, libros y archivos por período.",
        planned: ["Ventas y compras en CSV", "Libros contables", "ZIP de comprobantes del período"],
      },
      {
        id: "pdt621",
        label: "Preliquidación 621",
        path: "reportes/pdt621",
        permission: "accounting:read",
        summary: "Estimado de IGV y pago a cuenta de renta.",
        planned: ["Casillas del Formulario Virtual 621", "Detalle del cálculo"],
      },
    ],
  },
  {
    id: "configuracion",
    label: "Configuración",
    items: [
      {
        id: "empresa",
        label: "Empresa",
        path: "configuracion/empresa",
        permission: "company:read",
        summary: "Datos tributarios, domicilio fiscal y establecimiento.",
        planned: [],
      },
      {
        id: "impresion",
        label: "Impresión",
        path: "configuracion/impresion",
        permission: "company:read",
        summary: "Logo, colores, datos comerciales y cuentas bancarias del PDF y el ticket.",
        planned: [],
      },
      {
        id: "series",
        label: "Series",
        path: "configuracion/series",
        permission: "series:read",
        summary: "Series y correlativos por tipo de comprobante.",
        planned: ["Alta de series", "Correlativo actual"],
      },
      {
        id: "credenciales",
        label: "Certificado y Clave SOL",
        path: "configuracion/credenciales",
        permission: "credentials:read",
        summary: "Certificado digital y usuario secundario SOL.",
        planned: ["Estado y vencimiento del certificado", "Carga y reemplazo (titular y administrador)", "Historial de cambios"],
      },
      {
        id: "usuarios",
        label: "Usuarios",
        path: "configuracion/usuarios",
        permission: "members:read",
        summary: "Miembros de la empresa y sus roles.",
        planned: ["Invitar usuarios", "Cambiar o retirar roles"],
      },
    ],
  },
];

/** @param {NavItem} item @param {Iterable<string>} permissions */
export function canAccess(item, permissions) {
  const granted = new Set(permissions);
  if (item.permission && !granted.has(item.permission)) return false;
  if (item.anyPermission && !item.anyPermission.some((permission) => granted.has(permission))) return false;
  return true;
}

/** Secciones y pantallas visibles para estos permisos; las secciones vacías se omiten. */
export function visibleNavigation(permissions) {
  const granted = [...(permissions ?? [])];
  return NAV_SECTIONS
    .map((section) => ({ ...section, items: section.items.filter((item) => canAccess(item, granted)) }))
    .filter((section) => section.items.length > 0);
}

/** @returns {{ section: NavSection, item: NavItem } | null} */
export function findNavItem(path) {
  for (const section of NAV_SECTIONS) {
    const item = section.items.find((candidate) => candidate.path === path);
    if (item) return { section, item };
  }
  return null;
}

/** Primera pantalla permitida (normalmente Inicio). */
export function firstAllowedPath(permissions) {
  const sections = visibleNavigation(permissions);
  return sections[0]?.items[0]?.path ?? null;
}
