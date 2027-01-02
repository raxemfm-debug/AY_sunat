# API REST

Servidor HTTP propio (`src/api`) sobre la capa de persistencia. Con `DATABASE_URL` guarda en PostgreSQL;
sin ella (solo fuera de producción) usa memoria.

```powershell
npm run api:dev          # http://127.0.0.1:3000
npm run doctor           # revisa .env, base de datos, migraciones y sesiones
```

Si la API no arranca o no se conecta, ejecuta primero `npm run doctor` ([diagnostico.md](diagnostico.md)).

El mismo servidor entrega la interfaz web en `/` y sus archivos en `/ui/...`, sin sesión porque no contienen datos;
los datos siempre pasan por `/api` con sesión. Detalle en [src/ui/README.md](../src/ui/README.md).

## Seguridad

- Todas las rutas, salvo `GET /health`, `POST /api/auth/login` y `POST /api/auth/register`, exigen una sesión de usuario:
  `Authorization: Bearer <token>` (el token lo entrega el inicio de sesión). Sin sesión, cualquier ruta responde 401.
- Cada ruta de empresa comprueba el rol del usuario **en esa empresa** (ver [usuarios-y-permisos.md](usuarios-y-permisos.md)).
  Quien no es miembro recibe 404, como si la empresa no existiera; un miembro sin permiso recibe 403.
- Quién cerró o reabrió un período se toma de la sesión, no del cuerpo de la solicitud.
- Fuera de localhost, publica la API solo detrás de HTTPS: el token viaja en cada solicitud.
- El certificado digital y la Clave SOL de cada empresa se guardan cifrados (AES-256-GCM) con `CREDENTIALS_MASTER_KEY`
  y **nunca se devuelven**: la API solo informa metadatos (vigencia, huella, usuario enmascarado).
  `hasCertificate` y `hasSolCredentials` indican si existen. Ver [credenciales-empresa.md](credenciales-empresa.md).
- `SUNAT_CERT_PATH` queda como certificado de respaldo del servidor para empresas sin certificado propio.
  En producción no se firma sin certificado ni se envía sin la Clave SOL de la empresa.
- El envío a SUNAT está apagado por defecto (`SUNAT_SEND_ENABLED=false`).
- Los errores internos responden `500 INTERNAL_ERROR` sin detalles; el detalle queda en el log del servidor.
- `API_BEARER_TOKEN` (token compartido) ya no se usa.

## Errores

```json
{ "error": { "code": "DUPLICATE_PURCHASE", "message": "..." } }
```

| Estado | Cuándo |
| --- | --- |
| 400 `INVALID_INPUT` | Estructura o formato inválido (campo faltante, código fuera de catálogo, período) |
| 401 `UNAUTHORIZED` / `INVALID_CREDENTIALS` | Sin sesión, sesión vencida o revocada, cuenta desactivada; correo o contraseña incorrectos |
| 403 `FORBIDDEN` | Tu rol en la empresa no permite la acción |
| 404 | Empresa, comprobante, compra o asiento inexistente, de otra empresa o de una empresa de la que no eres miembro |
| 409 | Duplicado, período cerrado, cambio concurrente, envío SUNAT desactivado, último titular (`LAST_OWNER`) |
| 429 `TOO_MANY_ATTEMPTS` | Demasiados inicios de sesión fallidos (cabecera `Retry-After`) |
| 422 | Regla tributaria o contable incumplida (RUC inválido, asiento descuadrado) |
| 503 `CERTIFICATE_NOT_CONFIGURED` | Falta el certificado del servidor |

## Rutas

### Sesión

| Método y ruta | Qué hace |
| --- | --- |
| `POST /api/auth/login` | `{ email, password }` → `{ token, tokenType, expiresAt, user }`. 5 fallos por correo (o 30 por IP) en 15 min bloquean nuevos intentos |
| `POST /api/auth/logout` | Revoca la sesión actual |
| `GET /api/auth/me` | Usuario y empresas a las que tiene acceso, con rol y permisos |
| `POST /api/auth/password` | `{ currentPassword, newPassword }`; cierra las demás sesiones del usuario |
| `POST /api/auth/register` | `{ email, fullName, password }`. Solo si `API_ALLOW_SIGNUP=true` |

Las sesiones duran `API_SESSION_TTL_HOURS` (12 h por defecto). En la base solo se guarda el SHA-256 del token.

El conteo de intentos fallidos se guarda en PostgreSQL (`private.login_attempts`), así que con varias
instancias de la API todas comparten el mismo bloqueo. Se guarda solo el SHA-256 del correo y de la IP,
y el servidor borra periódicamente las ventanas vencidas. Sin base de datos (modo memoria, solo
desarrollo) el conteo vive en el proceso.

La IP es la de la conexión directa. Si la API queda detrás de un balanceador o proxy, todas las
solicitudes llegan con la IP del proxy y el límite por IP (30) se vuelve un límite global; el límite
por correo sigue funcionando igual.

### Miembros de una empresa

| Método y ruta | Permiso |
| --- | --- |
| `GET /api/companies/:companyId/members` | `members:read` |
| `GET /api/companies/:companyId/members/events` | `members:read` (historial de altas, cambios y bajas; `people` trae nombre y correo de cada persona citada, aunque ya no sea miembro) |
| `POST /api/companies/:companyId/members` | `members:manage` · `{ email, role }`; el usuario debe tener cuenta |
| `PATCH /api/companies/:companyId/members/:userId` | `members:manage` · `{ role }` |
| `DELETE /api/companies/:companyId/members/:userId` | `members:manage`, o cualquier miembro para retirarse a sí mismo |

### Certificado y Clave SOL de una empresa

| Método y ruta | Permiso |
| --- | --- |
| `GET /api/companies/:companyId/credentials` | `credentials:read` · estado sin secretos |
| `GET /api/companies/:companyId/credentials/events` | `credentials:read` · historial de cambios |
| `PUT /api/companies/:companyId/credentials/certificate` | `credentials:manage` · `{ pfxBase64, password }` (PFX/P12, máx. 64 KB) |
| `PUT /api/companies/:companyId/credentials/sol` | `credentials:manage` · `{ solUser, solPassword }` |
| `DELETE /api/companies/:companyId/credentials/certificate` o `/sol` | `credentials:manage` |

Sin `CREDENTIALS_MASTER_KEY` el estado se puede consultar, pero guardar responde `503 ENCRYPTION_NOT_CONFIGURED`.

### Logo y datos para PDF y ticket

| Método y ruta | Permiso |
| --- | --- |
| `GET /api/companies/:companyId/branding` | `company:read` · `{ settings, effectiveColors, logo, updatedAt }` (`logo` sin bytes) |
| `PUT /api/companies/:companyId/branding` | `company:update` · reemplaza todos los datos comerciales |
| `PUT /api/companies/:companyId/branding/logo` | `company:update` · `{ image: "data:image/png;base64,..." }` |
| `GET /api/companies/:companyId/branding/logo` | `company:read` · la imagen |
| `DELETE /api/companies/:companyId/branding/logo` | `company:update` |
| `POST /api/companies/:companyId/branding/preview?format=a4\|ticket` | `company:read` · PDF de muestra |

- `settings`: `primaryColor` y `accentColor` (`#RRGGBB`), `slogan`, `commercialAddress`, `phone`, `whatsapp`, `email`,
  `website`, `socialMedia`, `commercialFooter` (hasta 300 caracteres, admite saltos de línea) y `bankAccounts`
  (hasta 4: `bank`, `currency` PEN/USD, `accountType` Corriente/Ahorros/Detracciones opcional, `accountNumber`,
  `cci` de 20 dígitos opcional). `PUT` reemplaza todo: lo que no se envía queda vacío. Campos vacíos o `null` se omiten.
  Un error responde `400 INVALID_INPUT` con `details.fields: [{ field, message }]` (p. ej. `bankAccounts.0.cci`).
- Logo: PNG o JPG reales (se revisan los bytes, no solo el tipo declarado), hasta 300 KB y entre 32 y 2000 px
  por lado. SVG no se acepta. Se guarda en `private.company_branding` y solo lo ven miembros de la empresa.
- El domicilio fiscal de la empresa se imprime siempre; `commercialAddress` se agrega como "Dirección comercial"
  cuando es distinta.
- El PDF y el ticket de cada emisión, y las descargas `/cpe/:id/files/pdf|ticket` y el ZIP del período,
  usan los datos vigentes (también al volver a descargar comprobantes anteriores). El XML no cambia.
- La vista previa usa los datos reales del emisor y un cliente y montos ficticios, con la marca de agua
  "MUESTRA SIN VALOR TRIBUTARIO". Con cuerpo `{ branding: {...} }` muestra datos aún no guardados (no los guarda);
  el logo es siempre el guardado.

### Empresas

`GET /api/companies` lista solo las empresas de las que el usuario es miembro, con su rol.
`POST /api/companies` lo puede usar cualquier usuario autenticado y lo deja como titular.

| Método | Ruta | Descripción |
| --- | --- | --- |
| GET | `/api/companies?active=true` | Listar |
| POST | `/api/companies` | Registrar (crea series por defecto según régimen) |
| GET | `/api/companies/:companyId` | Detalle |
| PATCH | `/api/companies/:companyId` | Actualizar datos comerciales y de domicilio |
| GET / POST | `/api/companies/:companyId/series` | Listar / crear series |

`POST /series` recibe `{ cpeType, series, description?, initialCorrelative? }`. La serie tiene 4 letras o números y
empieza con la letra que exige SUNAT: `F` para facturas (01), `B` para boletas (03), `F` o `B` para notas de crédito y
débito (07, 08) según el comprobante que modifican, y `T` para guías (09); si no, responde 400. `initialCorrelative` es el
último número ya emitido (0 a 99 999 999; por defecto 0): el siguiente comprobante recibe ese número + 1. Una serie
repetida para el mismo tipo responde 409.

En `PATCH`, los campos omitidos no cambian. `tradeName: null` o `""` borra el nombre comercial; `legalName`,
`ubigeo`, `department`, `province`, `district`, `addressLine` y `establishmentCode` no pueden enviarse vacíos (400).

`establishmentCode` (opcional en `POST` y `PATCH`) es el código de establecimiento anexo registrado en SUNAT,
de 4 dígitos; `0000` es el domicilio fiscal y es el valor por defecto. Va en `cbc:AddressTypeCode` de cada comprobante:
sin él SUNAT rechaza facturas y notas de crédito (error 3030).

### Comprobantes electrónicos (01, 03, 07)

| Método | Ruta | Descripción |
| --- | --- | --- |
| POST | `/api/companies/:companyId/cpe` | Emitir: cálculo, UBL 2.1, firma, ZIP, guardado |
| GET | `/api/companies/:companyId/cpe?cpeType&series&status&startDate&endDate&clientDocNumber&fullNumber&limit&offset` | Listar (máx. 200 por página). Responde `{ data, limit, offset, hasMore }`. `fullNumber` (`F001-25` o `F001-00000025`) busca un número exacto |
| GET | `/api/companies/:companyId/cpe/:cpeId` | Detalle con ítems y, en facturas y boletas, `creditNotes` (notas que lo modifican, con `counts: false` si fueron rechazadas o dadas de baja) |
| GET | `/api/companies/:companyId/cpe/:cpeId/credit-note-source` | Datos para emitir una nota de crédito (`cpe:emit`): cliente, moneda, líneas listas para reenviar, `creditedTotal`, `remainingTotal`, `seriesPrefix` y `blockers` |
| GET | `/api/companies/:companyId/cpe/emission-options` | Si el servidor envía a SUNAT, a qué ambiente y si tu rol puede enviar (`cpe:emit`) |
| POST | `/api/companies/:companyId/cpe/preview` | Vista previa: mismo cuerpo que emitir; valida y calcula sin reservar número, guardar, firmar ni enviar (`cpe:emit`). Devuelve `nextFullNumber`, `items`, `totals` y `creditTerms`. El número es indicativo: si otra emisión ocurre antes, se asigna el siguiente |

```json
POST /api/companies/{id}/cpe
{
  "cpeType": "03",
  "series": "B001",
  "client": { "docType": "1", "docNumber": "45678912", "name": "CLIENTE FINAL" },
  "paymentMethod": "CONTADO",
  "items": [
    { "description": "Producto", "quantity": 2, "unitPrice": "59.00", "priceIncludesIgv": true, "affectationType": "10" }
  ],
  "options": { "returnFiles": ["pdf", "xml"], "validateXsd": true }
}
```

Sin `issueDate`/`issueTime` se usa la fecha y hora de Lima. `returnFiles` admite `xml`, `zip`, `pdf`, `ticket`, `cdr`
(binarios en Base64). La nota de crédito (07) exige `creditNoteInfo`.

**Controles de la nota de crédito** (al emitir y en la vista previa; `422` con código propio):

- El comprobante modificado debe existir en la empresa, ser factura o boleta y estar firmado, enviado o aceptado
  (no rechazado, de baja ni sin firmar). La serie de la nota empieza con su letra (`F…` o `B…`).
- Mismo cliente (tipo y número de documento) y moneda; fecha no anterior al original.
- La suma de las notas que cuentan (todas menos rechazadas y de baja) no supera el total del original.
- Las notas de un mismo comprobante se emiten de una en una **dentro de cada proceso** de la API. Con varias
  instancias detrás de un balanceador, dos notas simultáneas del mismo comprobante aún podrían pasar el control a la vez.
- Estos controles están en la API; el orquestador (`CpeEmissionOrchestrator`) usado directamente, como en
  `npm run sunat:beta`, no los aplica.

Una factura (01) con `"paymentMethod": "CREDITO"` exige `installments`: de 1 a 60 cuotas
`{ "amount": "118.00", "dueDate": "2027-01-07" }`, con vencimientos posteriores a la emisión y que sumen el total
(si no, `422`; SUNAT las rechaza con el error 3249). El comprobante guarda `pendingAmount` y las cuotas numeradas, que
se devuelven en el detalle y se imprimen en el PDF y el ticket (RS 193-2020/SUNAT). El monto neto pendiente es el
total, porque el sistema aún no maneja retenciones ni detracciones.

`affectationType` admite `10` (gravado), `20` (exonerado) y `30` (inafecto), y se pueden mezclar en un mismo
comprobante. El IVAP (`17`) aún no genera XML (422).

**Exportación** (`40`, tributo 9995 EXP, sin IGV): solo en factura y en su nota de crédito, con **todas** las líneas
en `40` (no se mezcla con ventas internas ni gratuitas) y sin descuento global. El valor va en
`operacionesExportacion` (campo 14 del RVIE y casilla 106 del 621).

```json
{
  "cpeType": "01", "series": "F001", "currency": "USD", "exchangeRate": "3.750", "paymentMethod": "CONTADO",
  "operationType": "0200",
  "client": { "docType": "0", "docNumber": "US-99887766", "name": "ACME IMPORTS LLC", "address": "100 MAIN ST, MIAMI", "countryCode": "US" },
  "items": [{ "description": "Café en grano", "quantity": 10, "unitPrice": "250.00", "priceIncludesIgv": false, "affectationType": "40" }]
}
```

- `operationType` (Catálogo 51): `0200` bienes (por defecto si todas las líneas son 40), `0201` servicios prestados
  en el país a no domiciliados y `0208` servicios prestados parcialmente en el extranjero. `0202`-`0207` responden
  422: exigen datos que aún no se generan (p. ej. los del huésped en hospedaje, SUNAT 3136).
- `serviceUseCountry`: país (ISO 3166-1 de 2 letras, distinto de `PE`) donde se usa el servicio; obligatorio en
  `0201` y `0208`, no se admite en `0200`.
- El adquirente no puede tener RUC: documento tributario del no domiciliado (`docType` `0`, hasta 15 letras, dígitos
  o guiones) o pasaporte (`7`), con nombre. `client.countryCode` (ISO de 2 letras) es opcional.
- La nota de crédito (`07` o `11` ajuste de exportación) repite las líneas `40` y no lleva `operationType` ni
  `serviceUseCountry`: los toma de la factura.

**Transferencias gratuitas** (bonificaciones, muestras, retiros): `11`-`16` (retiro gravado), `21` (exonerado) y
`31`-`36` (inafecto). En `unitPrice` va el **valor referencial** (mayor a cero) y no se admiten descuentos. No se
cobra nada: el valor va en `operacionesGratuitas` y no suma al total a pagar. En los retiros gravados el emisor asume
el IGV del valor referencial, que se informa en `igvGratuitas` (no se cobra al cliente). El XML usa el tributo 9996
GRA, precio referencial tipo 02 y la leyenda 1002; el PDF y el ticket marcan la línea como gratuita e imprimen
"TRANSFERENCIA GRATUITA". Un comprobante solo gratuito tiene total 0.00.

Las **notas de crédito** de un comprobante con gratuitas repiten las líneas que corrigen con su mismo `affectationType`
y valor referencial: la anulación total (`01`) incluye los obsequios y devuelve solo lo cobrado; una devolución solo
de un obsequio (`07`) tiene total 0.00. La nota lleva la leyenda 1002 cuando tiene alguna línea gratuita.

Boleta a clientes varios: `"client": { "docType": "0" }`. Sin `docNumber` ni `name` se usan `00000000` y
`CLIENTES VARIOS`. Solo vale hasta S/ 700 (en dólares, convertido con `exchangeRate`); por encima, y en toda factura o
nota de crédito de factura (salvo la exportación a un no domiciliado identificado), responde 422. El nombre del cliente debe tener al menos 3 caracteres.

### Compras (RCE)

| Método | Ruta | Descripción |
| --- | --- | --- |
| POST | `/api/companies/:companyId/purchases` | Registrar (409 si el comprobante ya existe) |
| POST | `/api/companies/:companyId/purchases/preview` | Calcular sin guardar: `{ record, duplicate }` (`duplicate` es el registro existente con el mismo CAR, o `null`) |
| GET | `/api/companies/:companyId/purchases/suppliers?search=&limit=` | Proveedores de la empresa por nombre o inicio del número (máx. 50) |
| GET | `/api/companies/:companyId/purchases?period=YYYY-MM` | Listar el período |
| GET | `/api/companies/:companyId/purchases/summary?period=YYYY-MM` | Resumen mensual |
| GET | `/api/companies/:companyId/purchases/:car` | Detalle por CAR |
| PATCH | `/api/companies/:companyId/purchases/:car/sire-status` | `{ "status": "ACEPTADO" }` |

La empresa compradora siempre es la de la ruta; un `companyRuc` en el cuerpo se ignora.

Al registrar y en la vista previa se responde 400 si la emisión es posterior a hoy (hora de Lima), si el período de
anotación es anterior al mes de emisión, si el vencimiento es anterior a la emisión, o si una nota de crédito o débito
no indica el comprobante que modifica (o este es posterior a la nota). La vista previa exige `purchases:write`.

### Contabilidad

| Método | Ruta | Descripción |
| --- | --- | --- |
| POST | `/api/companies/:companyId/journal-entries` | Asiento (`status: "DRAFT"` o `"PENDING"` para borrador). `entryDate` debe caer dentro de `accountingPeriod` (si no, 400) |
| GET | `/api/companies/:companyId/journal-entries?period=YYYY-MM` | Libro Diario del período |
| POST | `/api/companies/:companyId/journal-entries/:entryId/post` | Contabilizar borrador |
| GET | `/api/companies/:companyId/periods/:period` | Estado del período |
| GET | `/api/companies/:companyId/periods?year=YYYY` | Los 12 meses del ejercicio (`status`, `totalEntries`, `postedEntries`, `pendingEntries`, totales), con `accounting:read` |
| GET | `/api/companies/:companyId/periods/:period/closing-check[?allowEmptyPeriod=true]` | Revisión previa al cierre, sin cambiar nada: `{ period, validation, trialBalance, fiscalYearClosed }`. `validation` trae `errors`, `warnings`, `pendingEntries` y `unbalancedEntries`. Con `accounting:read` |
| POST | `/api/companies/:companyId/periods/:period/close` | Cierre mensual (`accounting:close_period`). Cuerpo opcional `{ notes?, allowEmptyPeriod? }`. Rechaza (422) si hay asientos en borrador o pendientes, asientos descuadrados, un mes sin asientos sin `allowEmptyPeriod`, o el ejercicio ya cerrado |
| POST | `/api/companies/:companyId/periods/:period/reopen` | Reapertura (`accounting:reopen_period`). Cuerpo `{ reason }` obligatorio; quien reabre se toma de la sesión. Un mes abierto responde 422 |
| GET | `/api/companies/:companyId/trial-balance?period=YYYY-MM` | Balance de comprobación (solo asientos contabilizados) |
| GET | `/api/companies/:companyId/general-ledger?period=YYYY-MM` | Libro Mayor (solo asientos contabilizados) |
| GET | `/api/companies/:companyId/accounting/accounts` | Catálogo PCGE inicial (`code`, `name`, `element`, `nature`, `level`, `isMoveable`), con `accounting:read`. No es exhaustivo: se aceptan divisionarias que no estén aquí |

El Libro Diario incluye borradores y pendientes con su `status`; el Mayor, el Balance y sus CSV cuentan solo los
contabilizados (`POSTED`; un asiento antiguo sin estado se trata como contabilizado).

Al cerrar un mes se guarda su Balance de Comprobación (`trialBalanceSnapshot`) y se bloquea registrar o contabilizar
asientos de ese mes. Los meses anteriores con asientos que siguen abiertos solo generan un aviso (`warnings`), no
impiden el cierre. Al reabrir se conservan los datos del último cierre (`closedAt`, `closedBy`, `closingNotes`) junto
con los de la reapertura (`reopenedAt`, `reopenedBy`, `reopenReason`); no hay un historial de eventos aparte.
| GET | `/api/accounting/annual-close?companyId=…&fiscalYear=AAAA` | Estado del ejercicio (`OPEN`/`CLOSED`), revisión y registro del cierre (`accounting:read`) |
| POST | `/api/accounting/annual-close/preview` / `confirm` | Vista previa con bloqueos y asientos; confirmación con `expectedRevision` (409 `STALE_PREVIEW` si el libro cambió) |

Cierre anual: en modo memoria usa el mismo libro que el resto de la contabilidad. Con el ejercicio cerrado no se registran, contabilizan, cierran ni reabren asientos o meses de ese año. Si se pide la apertura y enero del ejercicio siguiente está cerrado, la vista previa no permite cerrar. No hay endpoint para reabrir un ejercicio.

## Resumen diario (RC) y comunicación de baja (RA)

Las boletas y sus notas de crédito se informan a SUNAT en un **resumen diario** (RC). Las facturas y sus notas se anulan con una **comunicación de baja** (RA); las boletas se anulan con un resumen diario con estado `3`. Ambos se envían con `sendSummary`, SUNAT devuelve un **ticket** y el resultado (CDR) se consulta con `getStatus`.

| Método | Ruta | Permiso |
|---|---|---|
| POST | `/api/companies/:id/sunat/daily-summaries` | `cpe:send_sunat` |
| POST | `/api/companies/:id/sunat/voidings` | `cpe:void` |
| GET | `/api/companies/:id/sunat/daily-summaries/pending` | `cpe:read` |
| GET | `/api/companies/:id/sunat/voidings/candidates` | `cpe:read` |
| GET | `/api/companies/:id/sunat/batches?kind=RC\|RA&status=...` | `cpe:read` |
| GET | `/api/companies/:id/sunat/batches/:batchId?include=xml,cdr` | `cpe:read` |
| POST | `/api/companies/:id/sunat/batches/:batchId/send` | `cpe:send_sunat` (+ `cpe:void` si da de baja) |
| POST | `/api/companies/:id/sunat/batches/:batchId/status` | igual que `send` |

`cpe:void` lo tienen Titular, Administrador y Facturador.

**Gratuitas en el resumen.** Hasta el 31/12/2026 se informan en un solo importe con el código 05. Desde el
01/01/2027 SUNAT desactiva el 05 y exige el desglose 06 (gravadas), 07 (exoneradas) y 08 (inafectas), el IGV de las
gratuitas gravadas (tributo 9996 con su tasa) y el nombre del adquiriente. El sistema elige el formato por la fecha de
generación del resumen.

### Flujo

- `GET .../voidings/candidates` lista los comprobantes aceptados (01, 03, 07) emitidos dentro del plazo que no tienen otra baja vigente: destino (`RA` comunicación de baja o `RC` resumen con estado 3), `daysLeft`, notas de crédito vigentes que los modifican (`creditNotes`) y `blockedReason` si no se pueden dar de baja. `POST .../voidings` acepta `send: true` y `async: true` como el resumen diario (enviar exige además `cpe:send_sunat`); cada lote devuelve su `job`.
0. `GET .../daily-summaries/pending` lista, por fecha de emisión, las boletas y notas de boleta firmadas que no están en ningún resumen vigente: cantidad, total por moneda (las notas restan), días transcurridos, `daysLeft` y `expired` según el plazo configurado, y notas sin la boleta que modifican. `GET .../batches` incluye en cada lote `lineCount`, `informCount` y `voidCount`.
1. `POST .../daily-summaries` con `{ "referenceDate": "2026-12-04" }` toma todas las boletas y notas de crédito de boleta **firmadas** de esa fecha que no estén en otro lote. Con `cpeIds` se eligen cuáles. Con `"send": true` también se envía.
2. `POST .../voidings` con `{ "items": [{ "cpeId": "...", "reason": "Error en el RUC" }] }`. Solo comprobantes **aceptados**. Devuelve un lote por tipo (RA/RC) y fecha de emisión.
3. `POST .../batches/:id/send` → `EN_PROCESO` con `ticket`. Si SUNAT no entrega ticket queda `ERROR_ENVIO` y se puede reenviar.
4. `POST .../batches/:id/status` → `EN_PROCESO` (aún procesando), `ACEPTADO` o `RECHAZADO`.
   - Aceptado: los comprobantes informados pasan a `ACEPTADO`; los dados de baja, a `DE_BAJA`.
   - Rechazado: los comprobantes quedan libres para un nuevo lote.

Estados del lote: `GENERADO`, `EN_PROCESO`, `ACEPTADO`, `RECHAZADO`, `ERROR_ENVIO`. El identificador sigue `RC-YYYYMMDD-N` / `RA-YYYYMMDD-N` (correlativo por empresa, tipo y fecha de generación) y el archivo `{RUC}-RC-YYYYMMDD-N.zip`.

Errores: `NOTHING_TO_SUMMARIZE` (422), `CPE_NOT_ELIGIBLE` (422, con `details.problems`), `BATCH_CONFLICT` (409: el comprobante ya está en un lote vigente), `DEADLINE_EXCEEDED` (422), `INVALID_STATE` (409), `SUNAT_SEND_DISABLED` (409), `SOL_CREDENTIALS_MISSING` (422).

> **Pendiente de validar con SUNAT:** el plazo (7 días desde la emisión, configurable con `batchMaxDaysAfterIssue`), los campos exactos de los XML `SummaryDocuments-1` / `VoidedDocuments-1` y los códigos de respuesta se basan en la guía técnica de SUNAT, pero aún no se contrastaron con los XSD oficiales ni con el servicio beta. Las notas de crédito emitidas antes de esta versión no guardaban la boleta que modifican y deben emitirse de nuevo para informarlas.

## Cola de envío a SUNAT

Los envíos a SUNAT pueden ir por una **cola**: la API responde enseguida y un trabajador envía, reintenta cuando SUNAT o la red fallan y consulta los tickets de los lotes hasta tener respuesta.

### Cómo correrla

- `SUNAT_QUEUE_WORKER=true` (valor por defecto fuera de producción): la cola corre dentro de la API (`npm run api:dev`).
- `SUNAT_QUEUE_WORKER=false` (valor por defecto en producción) y `npm run worker` en otra terminal (o `npm run worker:start` tras `npm run build`). Se pueden correr varios trabajadores contra la misma base: cada trabajo lo toma uno solo.
- Sin `DATABASE_URL` la cola vive en memoria y siempre corre dentro de la API.

`npm run doctor` avisa si hay trabajos atrasados (no hay trabajador en marcha) o fallidos.

### Encolar

| Método | Ruta | Permiso | Qué hace |
|---|---|---|---|
| POST | `/api/companies/:id/cpe` con `options.queue: true` | `cpe:emit` + `cpe:send_sunat` | Emite, firma y encola el envío. Responde 201 con `job`. |
| POST | `/api/companies/:id/cpe/:cpeId/send` | `cpe:send_sunat` | Encola el envío (o reenvío) de un comprobante `FIRMADO_XML` o `ENVIADO_SUNAT`. 202. |
| POST | `/api/companies/:id/sunat/daily-summaries` con `send: true, async: true` | como el resumen | Genera el resumen y encola su envío. |
| POST | `/api/companies/:id/sunat/batches/:batchId/send?async=true` | como el envío del lote | Encola el envío del lote. 202. |

Además:
- Si el envío al emitir falla por la red o porque SUNAT no responde (`status: "ERROR_COMUNICACION"`), el reintento se encola solo y la respuesta trae `job`.
- Tras cualquier envío de lote con ticket (directo o por la cola), la consulta del ticket queda programada (`job` de tipo `POLL_BATCH`). El trabajador también programa la consulta de lotes `EN_PROCESO` que no tengan ninguna.
- Encolar dos veces lo mismo devuelve el trabajo que ya estaba pendiente (`created: false`): no se duplican envíos.
- Se reenvía exactamente el XML firmado al emitir (mismo hash que el impreso). Los comprobantes emitidos antes de esta versión no tienen el XML guardado y responden `CPE_XML_MISSING`.

### Consultar y reintentar

| Método | Ruta | Permiso |
|---|---|---|
| GET | `/api/companies/:id/sunat/queue-status` | `cpe:read` |
| GET | `/api/companies/:id/sunat/jobs?status=&kind=&targetId=&limit=&offset=` | `cpe:read` |
| GET | `/api/companies/:id/sunat/jobs/:jobId` | `cpe:read` |
| POST | `/api/companies/:id/sunat/jobs/:jobId/retry` | `cpe:send_sunat` (+ `cpe:void` si el lote da de baja) |

Tipos: `SEND_CPE`, `SEND_BATCH`, `POLL_BATCH`. Estados: `PENDING`, `RUNNING`, `DONE`, `FAILED`. Cada trabajo muestra `attempts`, `runAt` (próximo intento), `lastErrorCode`, `lastError` y `result`.

La lista responde `{ data, limit, offset, hasMore }` (`limit` hasta 200, 50 por defecto). Cada trabajo (en la lista, el detalle y el reintento) trae `target`, lo que envía o consulta:

- Comprobante: `{ kind: "CPE", label: "F001-00000001", type: "01", status, issueDate, clientName, total, currency, sunatResponseCode, sunatDescription }`.
- Lote: `{ kind: "BATCH", label: "RC-20261220-1", type: "RC" | "RA", status, issueDate, ticket, sunatResponseCode, sunatDescription }`.
- `{ kind, label: null }` si el comprobante o el lote ya no existe.

`queue-status` resume la cola de la empresa sin descifrar credenciales:

```json
{
  "sunatSendEnabled": true,
  "sunatEnvironment": "beta",
  "solCredentialsMissing": false,
  "canSend": true,
  "canVoid": true,
  "counts": { "pending": 2, "running": 0, "failed": 1, "done": 14, "overdue": 1 },
  "maxAttempts": 7,
  "maxPolls": 40
}
```

`overdue` cuenta los pendientes que debían correr hace más de 2 minutos y los `RUNNING` con la reserva vencida: si crece, no hay trabajador en marcha. `solCredentialsMissing` solo es `true` en producción. `canSend` y `canVoid` dicen si el rol del usuario puede enviar o dar de baja.

### Reintentos

| Respuesta | Qué hace la cola |
|---|---|
| Red caída, HTTP 408/429/5xx, o SUNAT "no puede responder" (0100, 0109, 0125, 0130-0138, 0200, 0201, 0250, 0251, 0253, 0307) | Reintenta: 30 s, 1, 2, 4, 8, 16 y 30 min (±20 %), hasta `SUNAT_QUEUE_MAX_ATTEMPTS`. |
| CDR (aceptado, con observaciones o rechazado) o rechazo 2000-3999 | Termina (`DONE`) y aplica el estado al comprobante. |
| Otros códigos 0100-1999 (Clave SOL incorrecta, nombre de archivo, comprobante ya registrado...) | `FAILED` sin reintentar. El comprobante sigue `FIRMADO_XML`: corrige la causa y usa `retry`. |
| Envío apagado o falta la Clave SOL en producción | `FAILED` sin llamar a SUNAT. |
| Ticket "en proceso" (98) | Vuelve a consultar: 15 s, 22 s, 34 s... hasta 10 min entre consultas, máximo 40 consultas (`TICKET_TIMEOUT`). |

Si un trabajador se cae a mitad de un envío, su reserva vence a los 5 minutos y otro retoma el trabajo. Los trabajos `DONE` se borran a los 30 días.

> Qué códigos se reintentan es criterio nuestro a partir del catálogo de errores de SUNAT: ajústalo con lo que veas en homologación. Si SUNAT recibió un comprobante pero la respuesta se perdió, el reenvío puede devolver un código de "ya registrado" (p. ej. 1033); la cola lo marca `FAILED` para revisarlo, y la consulta de CDR por número (getStatusCdr) queda para el punto de homologación.

## Reportes y descargas

Todos los reportes son por período (`period=AAAA-MM`) y por empresa. Cada ruta pide el mismo permiso de lectura que el dato que muestra; un comprobante o lote de otra empresa responde 404 (`CPE_NOT_FOUND`, `BATCH_NOT_FOUND`).

### Registros y preliquidación

| Método | Ruta | Permiso | Formatos (`format=`) |
|---|---|---|---|
| GET | `/api/companies/:id/reports/sales?period=` | `cpe:read` | `json` (por defecto), `csv`, `rvie` (ZIP con el TXT) |
| GET | `/api/companies/:id/reports/purchases?period=` | `purchases:read` | `json`, `csv`, `rce` (ZIP con el TXT) |
| GET | `/api/companies/:id/reports/sire?book=rvie\|rce&period=` | `cpe:read` (RVIE), `purchases:read` (RCE) | JSON: vista previa del TXT de SIRE |
| GET | `/api/companies/:id/reports/pdt621?period=` | `accounting:read` | `json`, `csv` (casillas) |
| GET | `/api/companies/:id/reports/journal?period=` | `accounting:read` | CSV del Libro Diario |
| GET | `/api/companies/:id/reports/general-ledger?period=` | `accounting:read` | CSV del Libro Mayor |
| GET | `/api/companies/:id/reports/trial-balance?period=` | `accounting:read` | CSV del Balance de Comprobación, con fila de totales |
| GET | `/api/companies/:id/reports/dashboard?period=` | `company:read` | JSON; cada sección trae `available: false` si el rol no puede verla |

Reglas del registro de ventas:
- No entran `BORRADOR`, `CALCULADO` ni `RECHAZADO`.
- `FIRMADO_XML` y `ENVIADO_SUNAT` entran, con aviso de que aún no tienen respuesta de SUNAT.
- `DE_BAJA` aparece con importes en cero en el RVIE (el reemplazo de propuesta no tiene columna de estado).
- Las notas de crédito restan (importes negativos) y traen la fecha del comprobante que modifican.
- Los totales van en soles; una venta o compra en dólares sin tipo de cambio se suma sin convertir y genera aviso.
- En compras, las marcadas `EXCLUIDO` se listan pero no suman ni van al RCE; las que no dan derecho a crédito van a la columna "sin crédito".

#### TXT de SIRE (reemplazo de propuesta)

Siguen las plantillas oficiales "Estructura del Reemplazo" de SUNAT:

| | RVIE (Anexo 3) | RCE (Anexo 11) |
|---|---|---|
| Campos | 33 | 37 de datos; 38 a 41 vacíos (los completa SUNAT) |
| CAR | Campo 4 vacío | Campo 4 y CAR original (37) vacíos |
| Notas de crédito | En negativo. Del mismo mes: campos 15 y 17; de un mes anterior: 16 y 18 | En negativo, con el comprobante modificado en 28 a 32 |
| Tipo de cambio | 3 decimales | 3 decimales |

Sin comprobantes, el nombre del archivo lleva los indicadores de operaciones y de contenido en `0`.

Dos ajustes quedan abiertos hasta probarlos en SIRE con una propuesta real:

| Ajuste | Variable (por defecto) | Por descarga |
|---|---|---|
| Palote al final de la línea | `SIRE_TXT_TRAILING_SEPARATOR=false` | `&trailingSeparator=true` |
| Campos del RCE | `SIRE_RCE_FIELD_COUNT=41` | `&rceFields=37` |

`npm run doctor` muestra el formato activo. Valores distintos responden `400 INVALID_INPUT`.

**Vista previa** (`GET /reports/sire`): acepta los mismos ajustes por descarga y usa el mismo generador que el ZIP.
Devuelve `zipFileName` y `fileName` (el TXT), `hasInformation`, `lineCount`, `fieldCount`, `fieldLabels`, `txtOptions` y
`serverDefaults`, `totals` (en soles), los comprobantes que no van (`left`), `pendingSunat`/`voided` (RVIE), `warnings`
y hasta 500 líneas con sus `fields` y la línea `raw` del TXT (`truncated: true` si hay más). Si hay comprobantes
repetidos trae `blocked` con el motivo, y la descarga RVIE/RCE responde `409 SIRE_DUPLICATES`.

#### Preliquidación 621

Toma lo emitido y lo comprado en el sistema. Si no envías `accumulatedNetRevenueBeforePeriod`, suma los ingresos de enero al mes anterior desde los comprobantes del sistema (`accumulatedSource: "CALCULADO"`). Parámetros opcionales: `previousIgvCreditBalance`, `previousIncomeTaxCreditBalance`, `igvPerceptions`, `igvRetentions` (importes), `incomeTaxCoefficient`, `prorrataCoefficient` (0 a 1) y `coefficientFromPdt625` (`true`/`false`). El Nuevo RUS responde `PDT621_NOT_APPLICABLE`.

Casillas que llena (según la ayuda oficial del Formulario Virtual 621):

- **100/101:** ventas gravadas e IGV, ya netas de las notas de crédito del mismo mes.
- **102/103:** solo notas de crédito sobre ventas de meses anteriores (se ubica cada nota por la fecha del comprobante que modifica).
- **105** ventas no gravadas, **106** exportaciones, **107/108** y **110/111** compras gravadas, **120** compras no gravadas, **173** prorrata.
- **140** impuesto resultante, **145** saldo a favor anterior, **184** tributo tras el saldo, **171** percepciones, **189** IGV a pagar.
- **301** ingresos netos, **312/302** pago a cuenta, **303** saldo a favor, **304** = 302 − 303, **307** a pagar.

Pago a cuenta (RG y RMT sobre 300 UIT): de enero a abril, el mayor entre el coeficiente y 1.5%. De mayo a diciembre, con `coefficientFromPdt625=true` se usa el coeficiente aunque sea menor; sin él, también el mayor de ambos. RER: 1.5% de los ingresos netos.

El `igvEstimate` del resumen del período usa el mismo cálculo (con prorrata) y devuelve las casillas 140 y 184, sin saldos ni percepciones informados.

> Es una **preliquidación**: revisa saldos, percepciones, retenciones y coeficientes con tu contador antes de presentar. El formato de los TXT se confirma recién al cargarlos en SIRE.

CSV: UTF-8 con BOM, separador coma y fin de línea CRLF (abre directo en Excel). Los textos que empiezan con `=`, `+`, `-` o `@` se anteponen con `'` para que Excel no los ejecute como fórmula.

### Archivos

| Método | Ruta | Permiso |
|---|---|---|
| GET | `/api/companies/:id/cpe/:cpeId/files/:kind` | `cpe:read` |
| GET | `/api/companies/:id/sunat/batches/:batchId/files/:kind` | `cpe:read` |
| GET | `/api/companies/:id/reports/cpe-archive?period=&include=xml,cdr,pdf` | `cpe:read` |

- `kind` de comprobante: `xml` (firmado), `zip` (como se envía a SUNAT), `cdr`, `pdf` (A4), `ticket` (80 mm). PDF y ticket aceptan `?inline=true` para verlos en el navegador.
- `kind` de lote (resumen diario o baja): `xml`, `cdr`.
- Nombres: `{RUC}-{tipo}-{serie}-{correlativo}.xml`; la constancia lleva el prefijo `R-`.
- El PDF se vuelve a generar con los datos guardados y el hash del XML firmado, así que el QR coincide con el original.
- El ZIP del período (`include` por defecto `xml,cdr`) trae carpetas `xml/`, `cdr/`, `pdf/` y un `indice.csv` con lo que se incluyó o faltó. Máximo 2.000 comprobantes, o 300 si incluye PDF (`ARCHIVE_TOO_LARGE`).

| Código | HTTP | Cuándo |
|---|---|---|
| `CPE_XML_MISSING` | 422 | Comprobante emitido antes de que se guardara el XML firmado |
| `CDR_NOT_AVAILABLE` | 404 | SUNAT aún no entregó la constancia |
| `CPE_NOT_SIGNED` | 409 | Sin firma: no tiene representación impresa |
| `ARCHIVE_TOO_LARGE` | 422 | El período supera el máximo por descarga |

Las descargas van con `cache-control: private, no-store`, `x-content-type-options: nosniff` y una política de contenido que impide ejecutar scripts si el archivo se abre en el navegador.
