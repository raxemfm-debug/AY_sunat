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
| `FACTURA_EXONERADA_INAFECTA` | Factura con un ítem gravado (10), uno exonerado (20) y uno inafecto (30) |
| `FACTURA_GRATUITA` | Factura gravada con bonificaciones gratuitas: retiro gravado (15), exonerado (21) e inafecto (31) |
| `FACTURA_EXPORTACION` | Factura de exportación de bienes (0200, afectación 40) en dólares a un no domiciliado (tipo 0) |
| `FACTURA_EXPORTACION_SERVICIO` | Factura de exportación de servicios parcialmente en el extranjero (0208), con país de uso |
| `BOLETA_DNI` | Boleta a cliente con DNI enviada con `sendBill` |
| `BOLETA_CLIENTES_VARIOS` | Boleta a clientes varios (tipo de documento 0), de menos de S/ 700 |
| `BOLETA_GRATUITA` | Boleta gravada con obsequios gratuitos: retiro gravado (13) e inafecto (33), enviada sola |
| `NC_FACTURA` | Nota de crédito tipo 01 (anulación) de la factura al contado |
| `NC_BOLETA` | Nota de crédito tipo 07 (devolución) de la boleta |
| `NC_FACTURA_GRATUITA` | Nota de crédito tipo 01 (anulación) de la factura con gratuitas, con todas sus líneas |
| `NC_GRATUITA_PARCIAL` | Nota de crédito tipo 07 (devolución) solo de un obsequio de esa factura: total 0.00 |
| `NC_BOLETA_GRATUITA` | Nota de crédito tipo 01 (anulación) de la boleta con gratuitas |
| `NC_EXPORTACION` | Nota de crédito tipo 07 (devolución parcial) de la factura de exportación |
| `RESUMEN_DIARIO` | Resumen diario (RC) con una boleta, `sendSummary` y consulta del ticket |
| `RESUMEN_GRATUITA` | Resumen diario (RC) de una boleta con un retiro gratuito gravado (13). Corre por defecto desde el 01/01/2027 |
| `RESUMEN_EXONERADA_VARIOS` | Resumen diario (RC) de una boleta exonerada e inafecta a clientes varios |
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

## Exoneradas, inafectas y clientes varios (11 de diciembre de 2026)

Los tres casos nuevos fueron aceptados (código 0) junto con los ocho anteriores: 11 de 11.

- Exonerada (20) va con el tributo 9997 EXO y la inafecta (30) con 9998 INA FRE. La cabecera lleva un subtotal por tributo con importe.
- Una boleta a clientes varios se envía con tipo de documento 0, número `00000000` y nombre `CLIENTES VARIOS`, hasta S/ 700. Por encima de ese importe hay que identificar al cliente. La factura y su nota de crédito siempre exigen RUC.
- SUNAT rechaza con el error 2022 un nombre de cliente de menos de 3 caracteres. El sistema lo valida antes de enviar.

Todavía no soportado: operaciones gratuitas (11–17, 21, 31–36), exportación (40), ISC, ICBPER, retenciones, percepciones y detracciones. El XML no se genera y la API responde 422 con el motivo.

Fuentes: [Pautas servicio BETA](https://orientacion.sunat.gob.pe/12-pautas-servicio-beta), [Servicios web disponibles](https://orientacion.sunat.gob.pe/01-servicios-web-disponibles).

## Operaciones gratuitas (12 de diciembre de 2026)

SUNAT beta aceptó con código 0, sin observaciones, facturas y boletas con transferencias gratuitas: solo retiro
gravado (13, total 0.00), gravado + retiro (10 + 15), solo exonerado gratuito (21), solo inafecto gratuito (31),
boleta 10 + 33 y la factura del caso `FACTURA_GRATUITA` (10 + 15 + 21 + 31).

**Resumen diario con gratuitas: pendiente hasta el 01/01/2027.** Hoy el beta rechaza el código 05 (error 2256) y
todavía no reconoce los códigos 06-08 del Catálogo 11 ("Valor no se encuentra en el catalogo"). Según las reglas de
validación de SUNAT actualizadas al 25/11/2026 (hoja Control de Cambios), desde el 01/01/2027 el resumen diario:

- reemplaza el 05 por 06 (gravadas), 07 (exoneradas), 08 (inafectas) y 09 (exportación);
- informa el IGV de las gratuitas en su propio total (tributo 9996 GRA, con `cbc:Percent`);
- informa el nombre del adquiriente (campo 10.3).

El sistema ya arma ese formato cuando el resumen se genera desde el 01/01/2027 y el formato anterior antes de esa
fecha. Por eso `RESUMEN_GRATUITA` se omite por defecto antes de esa fecha; en enero hay que correrlo
(`npm run sunat:beta -- --ruc <RUC> --casos RESUMEN_GRATUITA`) para confirmarlo. Mientras tanto, conviene no emitir
boletas con gratuitas en producción: su resumen podría ser rechazado.

## Notas de crédito de comprobantes con gratuitas (13 de diciembre de 2026)

SUNAT beta aceptó con código 0, sin observaciones:

- anulación (01) de una factura 10 + 15 + 21 + 31, con todas sus líneas;
- devolución (07) solo de la línea cobrada de esa factura;
- devolución (07) solo de un obsequio, con total 0.00;
- anulación (01) de una factura solo gratuita (13);
- anulación (01) de una boleta 10 + 13 + 33, enviada sola con `sendBill`.

Desde este cambio la nota de crédito también lleva la leyenda 1002 cuando tiene líneas gratuitas, igual que la
factura y la boleta; el beta la aceptó con y sin ella. El set completo (16 casos) pasó sin rechazos.

Una nota de crédito de boleta con gratuitas que se informe por resumen diario queda sujeta a lo mismo que la boleta:
hasta el 01/01/2027 el resumen con gratuitas no pasa el beta.

## Exportación (13 de diciembre de 2026)

SUNAT beta aceptó con código 0, sin observaciones:

- factura 0200 de bienes en USD y en PEN, a un no domiciliado (tipo 0) con y sin país/dirección, al contado y al crédito;
- factura 0201 a un cliente con pasaporte (7) y 0208, ambas con el país de uso del servicio (`cac:Delivery`);
- notas de crédito 07 (devolución parcial), 01 (anulación) y 11 (ajuste de exportación) de una factura 0200.

Estructura: `ProfileID` y `listID` del tipo de comprobante con el tipo de operación, línea con afectación 40 y tributo
9995 EXP FRE (IGV 0.00) y un subtotal de cabecera 9995. La factura 0202 (hospedaje) fue **rechazada** (3136: falta el
documento del huésped), así que 0202-0207 quedan bloqueados hasta implementar sus datos adicionales.
