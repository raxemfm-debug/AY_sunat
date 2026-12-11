# Pruebas en SUNAT beta

`npm run sunat:beta` emite un set de comprobantes de prueba contra el servicio beta de SUNAT y guarda los XML firmados, los ZIP enviados, las CDR y un informe.

```powershell
npm run sunat:beta -- --ruc 10XXXXXXXXX
npm run sunat:beta -- --ruc 10XXXXXXXXX --casos FACTURA_CONTADO,FACTURA_CREDITO
npm run sunat:beta -- --ayuda
```

También puedes poner `SUNAT_BETA_RUC=10XXXXXXXXX` en `.env`.

## Qué es seguro

- Solo usa `https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService` con el usuario `[RUC]MODDATOS`. No lee la Clave SOL y no envía nada a producción, aunque `SUNAT_ENVIRONMENT=production`.
- Trabaja con datos en memoria: no crea empresas, comprobantes ni correlativos en tu base de datos.
- Firma con el certificado de `SUNAT_CERT_PATH` si existe; si no, con uno autofirmado. Beta no exige un certificado registrado.

## Casos

| Caso | Qué prueba |
| --- | --- |
| `FACTURA_CONTADO` | Factura gravada al contado a un cliente con RUC |
| `FACTURA_CREDITO` | Factura al crédito con dos cuotas (monto pendiente y vencimientos) |
| `FACTURA_USD` | Factura en dólares con tipo de cambio |
| `BOLETA_DNI` | Boleta a cliente con DNI enviada con `sendBill` |
| `NC_FACTURA` | Nota de crédito tipo 01 (anulación) de la factura al contado |
| `NC_BOLETA` | Nota de crédito tipo 07 (devolución) de la boleta |
| `RESUMEN_DIARIO` | Resumen diario (RC) con una boleta, `sendSummary` y consulta del ticket |
| `BAJA_FACTURA` | Comunicación de baja (RA) de la factura al contado |

El comando termina con código 0 si no hay rechazos ni errores, y 1 si hay casos por corregir.
Los archivos quedan en `homologation-output/<RUC>-<fecha>/` (ignorado por Git): `informe.md`, `informe.json`, XML, ZIP y CDR.

## Primera ejecución real (8 de diciembre de 2026)

El primer envío al beta encontró tres errores que ya están corregidos:

| Código SUNAT | Problema | Corrección |
| --- | --- | --- |
| 3030 (4198 en boletas) | Faltaba el código de establecimiento anexo del emisor | `cbc:AddressTypeCode` en la dirección del emisor; `0000` (domicilio fiscal) por defecto, configurable con `establishmentCode` |
| 3249 | Factura al crédito sin cuotas | Campo `installments` (importe y vencimiento); el XML informa el monto pendiente y `Cuota001`, `Cuota002`... |
| 2992 | Resumen diario sin la tasa del IGV | `cbc:Percent` en cada línea del RC (18.00 por defecto) |

Con esas correcciones los ocho casos fueron aceptados (código 0).

También se corrigió la ruta de producción a `https://e-factura.sunat.gob.pe/ol-ti-itcpfegem/billService`, la publicada por SUNAT.

## Lo que beta no cubre

Beta valida la estructura y las reglas del XML. Para emitir en producción además necesitas:

1. RUC activo y habido.
2. Afiliación a "SEE - Del Contribuyente" en SUNAT Operaciones en Línea.
3. Certificado digital vigente, registrado ante SUNAT.
4. Usuario secundario SOL con permisos de emisión, guardado cifrado por empresa.

Aún no soportado y pendiente: afectaciones exonerada (20) e inafecta (30), y boletas a "clientes varios" sin documento de identidad.

Fuentes: [Pautas servicio BETA](https://orientacion.sunat.gob.pe/12-pautas-servicio-beta), [Servicios web disponibles](https://orientacion.sunat.gob.pe/01-servicios-web-disponibles).
