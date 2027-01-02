# Interfaz web de AYSunat

La interfaz es HTML, CSS y JavaScript nativo (módulos ES), sin dependencias ni paso de compilación.
El mismo servidor de la API la entrega:

```powershell
npm run api:dev
# abre http://127.0.0.1:3000/  (API_HOST/API_PORT de .env)
```

| Variable | Uso |
| --- | --- |
| `UI_ENABLED=false` | Apaga la interfaz; el servidor solo expone la API |
| `UI_DIR` | Carpeta de la interfaz (por defecto `src/ui`) |

## Estructura

| Archivo | Rol |
| --- | --- |
| `index.html` | Página única; carga `app/main.js` y `app/styles.css` |
| `app/main.js` | Inicio de sesión, estructura (barra superior, menú lateral, contenido) y pantallas |
| `app/navigation.js` | Mapa de navegación: secciones, pantallas y el permiso que habilita cada una |
| `app/router.js` | Rutas con hash: `#/login`, `#/empresas`, `#/empresas/nueva`, `#/e/<empresa>/<pantalla>` |
| `app/company-form.js` | Reglas del formulario de empresa (mismas que la API): RUC con dígito verificador, campos obligatorios y cambios a enviar |
| `app/company-settings.js` | Formulario de empresa para registrar o editar, con errores por campo y modo solo lectura |
| `app/companies.js` | Empresa activa (enlace → última usada → primera por razón social) y búsqueda |
| `app/company-selector.js` | Selector de empresa: búsqueda por razón social o RUC, teclado y lector de pantalla |
| `app/emission-form.js` | Reglas de Ventas › Emitir: documento del cliente por comprobante, ítems, exportación, cuotas y cuerpo para la API |
| `app/emission.js` | Pantalla de emisión con vista previa calculada por la API y confirmación |
| `app/sunat-queue-form.js` | Reglas de Ventas › Envíos a SUNAT: etiquetas, avisos de la cola, acciones por trabajo y facturas por enviar |
| `app/daily-summaries-form.js` | Reglas de Ventas › Resúmenes y bajas: plazos por fecha, estado de envío de cada resumen, acciones y generación por partes |
| `app/daily-summaries.js` | Pantalla de resúmenes y bajas: boletas por informar por fecha, resúmenes diarios (RC), dar de baja comprobantes aceptados y comunicaciones de baja (RA) con ticket, consulta, XML y CDR |
| `app/voidings-form.js` | Reglas de la baja: destino RA/RC, plazo, motivo, lotes que se generarán, avisos y armado del pedido |
| `app/purchases-form.js` | Reglas de Compras › Registro: documento del proveedor por comprobante, series, fechas y período, notas con comprobante modificado, detracción, ítems, filtros y cuerpo para la API |
| `app/purchases.js` | Pantalla del registro de compras: mes con totales en soles, detalle con estado en SIRE y registro con vista previa, aviso de duplicado y confirmación |
| `app/sire-form.js` | Reglas de Compras › SIRE: libros según permiso, consulta de vista previa y descarga con el mismo formato, bloqueo y confirmación de avisos, campos numerados y búsqueda |
| `app/sire.js` | Pantalla SIRE: libro RVIE o RCE, período, formato del TXT, nombre del archivo, totales, avisos, descarga del ZIP y cada línea campo por campo |
| `app/accounting-form.js` | Reglas de Contabilidad › Libros: subrutas, estado de cada asiento, importes en céntimos, búsqueda, totales del Diario y validación del asiento manual (partida doble, fecha en el período, cuentas que admiten movimiento) |
| `app/accounting-books.js` | Pantalla de libros contables: Libro Diario con contabilizar borradores, Libro Mayor por cuenta con saldo acumulado, Balance de Comprobación, CSV y registro de asientos manuales |
| `app/sunat-queue.js` | Pantalla de Envíos a SUNAT: estado de la cola, por enviar, trabajos, reintento y consulta de ticket |
| `app/api.js` | Cliente de la API con la sesión (`Authorization: Bearer`) |
| `app/dom.js` | Creación de nodos sin `innerHTML` |
| `annual-close-preview.js` | Componente de vista previa del cierre anual (se integrará en su pantalla) |

## Navegación

| Sección | Pantallas (permiso) |
| --- | --- |
| General | Inicio (`company:read`) |
| Ventas | Emitir comprobante (`cpe:emit`), Comprobantes, Envíos a SUNAT, Resúmenes y bajas (`cpe:read`) |
| Compras | Registro de compras (`purchases:read`), SIRE RVIE/RCE (RVIE con `cpe:read`, RCE con `purchases:read`) |
| Contabilidad | Libros (`accounting:read`), Cierre mensual (`accounting:close_period`), Cierre anual (`accounting:annual_close`) |
| Reportes | Reportes y descargas (`cpe:read`, `purchases:read` o `accounting:read`), Preliquidación 621 (`accounting:read`) |
| Configuración | Empresa e Impresión (`company:read`), Series (`series:read`), Certificado y Clave SOL (`credentials:read`), Usuarios (`members:read`) |

El menú muestra solo lo que el rol permite en la empresa activa. Abrir una pantalla sin permiso desde un enlace
muestra un aviso. Esto es comodidad visual: la API vuelve a validar cada permiso.

## Empresa activa

- Va en la dirección (`#/e/<empresa>/...`): un enlace copiado abre la misma empresa y pantalla.
- Un enlace a una empresa ajena o inexistente lleva a la empresa activa del usuario, con aviso.
- Se recuerda por usuario en este navegador (`localStorage`); al cambiar de empresa se mantiene la pantalla si el
  rol nuevo la permite, si no se va a Inicio, y se vuelven a leer roles y permisos.

## Configuración › Empresa

- Titular y administrador (`company:update`) editan razón social, nombre comercial, régimen, domicilio fiscal,
  código de establecimiento y estado (activa, habido). Los demás roles ven los datos en solo lectura.
- El RUC no se edita. Solo se envían los campos que cambiaron (`PATCH`); borrar el nombre comercial envía `null`.
- Cambiar el régimen muestra un aviso: afecta la preliquidación 621 desde ese momento.
- Con cambios sin guardar se pide confirmación antes de cambiar de pantalla o de empresa, cerrar sesión o cerrar la pestaña.
- `#/empresas/nueva` registra una empresa (quien la registra queda como titular). Se llega desde esta pantalla
  o desde el aviso "Aún no tienes empresas".

## Configuración › Impresión

- Logo, colores, eslogan, dirección comercial, teléfono, WhatsApp, correo, web, redes, mensaje al pie y hasta 4
  cuentas bancarias del PDF A4 y el ticket. Titular y administrador editan; los demás roles ven y abren la vista previa.
- El logo se guarda al elegirlo (PNG o JPG, hasta 300 KB); el resto con "Guardar cambios". El formulario valida lo mismo
  que la API y marca cada campo; la API vuelve a validar.
- "Vista previa A4" y "Vista previa ticket" abren un PDF de muestra con marca de agua en otra pestaña. Con cambios sin
  guardar muestran los del formulario, sin guardarlos.
- El domicilio fiscal (de Configuración › Empresa) se imprime siempre; la dirección comercial va aparte.

## Configuración › Series

- Todos los roles con `series:read` ven la tabla: tipo, serie, descripción, último número emitido, siguiente número y estado.
- Titular y administrador (`series:create`) agregan series de factura (F…), boleta (B…) y nota de crédito (F… si es de
  facturas, B… si es de boletas). La serie se escribe en mayúsculas y se avisa si ya existe para ese tipo.
- «Último número emitido» sirve para continuar la numeración de otro sistema: con 1250, el siguiente comprobante es
  `F002-00001251`. La pantalla muestra ese primer número antes de guardar.
- Una serie creada no se renombra ni se borra desde AYSunat. Con datos escritos sin guardar se pide confirmación antes de salir.

## Configuración › Certificado y Clave SOL

- Todos los roles con `credentials:read` ven si la empresa puede enviar a SUNAT, el estado del certificado (titular, emisor,
  vigencia, días para vencer, si figura el RUC, n.º de serie y huella SHA-256), el usuario SOL enmascarado y los últimos
  20 cambios. Nunca se muestran contraseñas, la Clave SOL ni la clave privada: la API no las devuelve.
- Titular y administrador (`credentials:manage`) suben o reemplazan el .pfx/.p12 (hasta 64 KB) con su contraseña, registran
  el usuario secundario SOL (sin el RUC delante; si lo escriben, se quita) y pueden quitar cualquiera de los dos.
  Reemplazar y quitar piden confirmación.
- Las contraseñas solo están en los campos del formulario: se envían una vez y se borran, también si la API rechaza el envío.
- Sin `CREDENTIALS_MASTER_KEY` en el servidor la pantalla explica cómo generarla (`npm run credentials:keygen`) y no ofrece guardar.

## Configuración › Usuarios

- La ven titular y administrador (`members:read`). Muestra cada persona con su rol, desde cuándo está y si su cuenta
  está desactivada, y un historial de los últimos 30 cambios con nombres, aunque la persona ya no sea miembro.
- Agregar: por correo, a una persona que ya tiene cuenta en AYSunat (`npm run user:create` o registro libre en desarrollo).
  Si no existe, la pantalla lo explica junto al campo.
- La pantalla solo ofrece cambios que la API acepta: solo un titular da, cambia o quita el rol de titular; nadie sube su
  propio rol; la empresa nunca se queda sin titular. Cambiar rol, quitar y salir piden confirmación.
- Si la persona baja su propio rol o sale de la empresa, se vuelven a leer sus permisos y se la lleva a una pantalla que sí puede abrir.

## Ventas › Emitir comprobante

Factura (01) y boleta (03). Requiere `cpe:emit` (titular, administrador, facturador).

- Solo ofrece series activas del tipo elegido; si no hay, avisa que se agregan en Configuración › Series.
- Cliente: la factura exige RUC (con dígito verificador); la boleta admite DNI, RUC, carné, pasaporte o clientes varios (hasta S/ 700, regla del motor).
- Ítems gravados, exonerados, inafectos, gratuitos (valor referencial, sin cobro) y exportación (solo factura; todas las líneas 40, cliente no domiciliado, tipo 0200/0201/0208 y país del servicio).
- Soles o dólares con tipo de cambio; coma o punto decimal.
- Contado o crédito (factura) con cuotas que deben vencer después de la emisión y sumar el total; «Repartir el total» las genera mensuales.
- La vista previa (`POST /cpe/preview`) se recalcula al escribir, con el mismo motor que la emisión; sus errores de negocio se muestran tal cual. «Emitir» solo se habilita cuando la vista previa corresponde a lo escrito.
- Al confirmar: si el servidor envía a SUNAT y el rol puede, se emite y se encola el envío; si no, queda firmado sin enviar. Luego se abren PDF A4, ticket y XML.
- Notas de crédito: se emiten desde Ventas › Comprobantes, abriendo el comprobante original.

## Ventas › Comprobantes

Requiere `cpe:read` (todos los roles). Rutas: `ventas/comprobantes`, `ventas/comprobantes/<id>` y `ventas/comprobantes/<id>/nota-credito`.

- Lista con filtros por mes (o todos los meses), tipo, estado y número o documento del cliente. Un número
  (`F001-25`) se busca en todos los meses. Pagina de 25 en 25 («Cargar más»). Los filtros se conservan al volver del detalle.
- Detalle: datos, estado SUNAT, líneas, totales, cuotas, código hash y las notas de crédito emitidas con lo acreditado
  y el saldo. Descargas: PDF A4 y ticket (se abren en otra pestaña), XML firmado, ZIP y, cuando SUNAT respondió, la CDR.
- Nota de crédito (`cpe:emit`): solo de facturas y boletas firmadas, enviadas o aceptadas; no de rechazadas ni dadas de
  baja. Motivos 01 anulación, 02 error en el RUC (solo factura), 06 devolución total, 07 devolución por ítem y 09
  disminución en el valor. Con saldo ya acreditado solo quedan 07 y 09.
  - 01, 02 y 06 repiten todas las líneas con sus importes (incluido el descuento global).
  - 07: se marcan las líneas y la cantidad devuelta (hasta lo vendido); el descuento de la línea se prorratea.
  - 09: se marcan las líneas y la rebaja sin IGV (hasta el valor de la línea); el IGV se recalcula. No aplica a gratuitas.
  - La serie debe empezar con la letra del original (`FC01` para facturas, `BC01` para boletas).
  - Misma vista previa que la emisión: muestra el número, los importes y el saldo que quedará. La API rechaza (422)
    una nota que supere el saldo, cambie el cliente o la moneda, o tenga fecha anterior al original.

## Ventas › Envíos a SUNAT

Requiere `cpe:read` (todos los roles). Ruta: `ventas/envios`. Enviar, reintentar y consultar exigen `cpe:send_sunat`
(y `cpe:void` si el lote es una comunicación de baja); los demás roles ven la cola en solo lectura.

- Avisos: envío apagado en el servidor (`SUNAT_SEND_ENABLED`), ambiente beta, falta de Clave SOL en producción,
  trabajos atrasados más de 2 minutos (señal de que no corre ningún trabajador: `npm run worker`) y trabajos fallidos.
- Contadores de pendientes, en curso, fallidos y terminados; al pulsarlos se filtra la lista.
- **Por enviar**: facturas y notas de crédito de facturas en `FIRMADO_XML` que no tienen un envío en la cola, con los
  días desde la emisión. «Enviar» las encola. Las boletas y sus notas no aparecen: se informan en el resumen diario.
- **Trabajos**: qué se envía o consulta (comprobante o lote con su ticket), estado e intento, cuándo corre o terminó, y
  el resultado o el último error. «Reintentar» devuelve un fallido a la cola con los intentos a cero; «Consultar ahora»
  pregunta a SUNAT por un ticket en proceso sin esperar a la cola. Filtros por estado y tipo; 25 por página.
- La pantalla se vuelve a leer cada 5 segundos mientras haya trabajos pendientes o en curso (no si la pestaña está oculta).
- En el detalle de un comprobante, «Enviar a SUNAT» encola el envío de una factura o nota de factura firmada.

## Compras › Registro de compras

Requiere `purchases:read` (titular, administrador, contador y consulta). Ruta: `compras/registro`; registrar exige
`purchases:write` (titular, administrador y contador). Subrutas: `compras/registro/nueva` y `compras/registro/<CAR>`
(el CAR va en minúsculas en la ruta y se consulta en mayúsculas).

- **Registro del mes**: período, búsqueda por proveedor, RUC o número, filtro por estado en SIRE y «solo sin crédito
  fiscal». Los totales salen de `GET /reports/purchases` (en soles: los dólares se convierten con su tipo de cambio,
  las notas de crédito restan y no se suman las excluidas de SIRE). «Descargar CSV» baja el mismo registro.
- **Detalle**: proveedor, fechas, período, moneda, pago por banco, detracción, comprobante modificado, CAR, ítems con su
  destino y clasificación, totales y, si no hay crédito fiscal, el motivo. Quien registra puede anotar el estado en
  SIRE (excluir pide confirmación).
- **Registrar compra**: tipo (factura, boleta, nota de crédito o de débito), serie y número, emisión, vencimiento y
  período de anotación (sigue al mes de emisión hasta que se cambia a mano); proveedor con autocompletado de los ya
  registrados (`GET /purchases/suppliers`); moneda y tipo de cambio, forma de pago y pago por banco; comprobante
  modificado para las notas; detracción; ítems con valor sin IGV, destino del IGV y clasificación.
- La vista previa (`POST /purchases/preview`) calcula IGV, total y crédito fiscal sin guardar, explica por qué no hay
  crédito (bancarización, detracción sin depósito, antigüedad) y avisa si el comprobante ya está registrado; en ese
  caso no deja registrar. Registrar pide confirmación y permite seguir con otra compra del mismo mes.

## Compras › SIRE (RVIE / RCE)

Rutas: `compras/sire` (abre el primer libro permitido), `compras/sire/rvie` (requiere `cpe:read`) y `compras/sire/rce`
(requiere `purchases:read`). Cada rol ve solo los libros que puede leer.

- **Vista previa** (`GET /reports/sire?book=&period=`): el mismo generador que arma el ZIP. Muestra el nombre del ZIP y
  del TXT, líneas, campos por línea, totales del registro en soles, los comprobantes que no van (borradores y rechazados
  en ventas; excluidos de SIRE en compras) y los avisos. Cada línea se abre para ver sus campos numerados con su nombre
  de la plantilla y la línea tal como va en el TXT. Se muestran hasta 500 líneas; la descarga lleva todas.
- **Formato del TXT**: palote final y, en el RCE, 37 o 41 campos. Por defecto se usa lo de `.env`; un cambio vale para
  esa descarga (y la sesión del navegador) y se avisa que difiere del servidor. «Usar lo del servidor» lo restablece.
- **Descarga**: con avisos hay que marcar «Revisé las advertencias»; con comprobantes repetidos no se puede descargar.
  El ZIP se carga en SIRE con «Reemplazar propuesta»: AYSunat no envía nada a SIRE ni cambia la propuesta.
- Un período sin comprobantes descarga el archivo vacío con el indicador «sin información» en el nombre.

## Contabilidad › Libros contables

Rutas: `contabilidad/libros` (Diario), `contabilidad/libros/mayor`, `contabilidad/libros/balance` y
`contabilidad/libros/diario/nuevo` (registrar asiento, requiere `accounting:write`). Leer requiere `accounting:read`.

- **Período**: selector de mes con su estado (abierto o cerrado). En un período cerrado no se registran asientos ni se
  contabilizan borradores; se reabre en Cierre mensual.
- **Libro Diario**: asientos en orden con número, fecha, glosa, estado e importe; búsqueda por glosa, cuenta, número o
  documento y filtro por estado. Cada asiento se abre para ver sus cuentas al Debe y al Haber. Los borradores y
  pendientes se ven aquí, se avisan, y quien puede escribir los contabiliza (con confirmación).
- **Libro Mayor**: cuentas con movimiento, Debe, Haber y saldo; cada cuenta se abre con sus movimientos y el saldo
  acumulado (D deudor, A acreedor). Solo cuenta lo contabilizado.
- **Balance de Comprobación**: sumas y saldos por cuenta, totales y si cuadra. Solo cuenta lo contabilizado.
- **CSV**: cada vista descarga su CSV de `/reports/journal`, `/reports/general-ledger` o `/reports/trial-balance`.
- **Registrar asiento**: período, fecha (dentro del período), glosa y líneas con cuenta PCGE (sugerencias del catálogo
  inicial), denominación, glosa y documento opcionales, Debe o Haber. Totales y diferencia en vivo; no deja enviar si
  no cuadra, si una cuenta agrupa (p. ej. `40`) o si una cuenta fuera del catálogo no tiene denominación. Se elige
  contabilizar o guardar como borrador y se confirma: un asiento contabilizado no se edita ni se borra.
- Importes en soles. Los asientos no se generan solos desde ventas o compras: se registran aquí o por la API.

## Contabilidad › Cierre mensual

Rutas: `contabilidad/cierre-mensual` (mes actual) y `contabilidad/cierre-mensual/AAAA-MM`. Requiere
`accounting:close_period`; reabrir requiere `accounting:reopen_period`.

- **Ejercicio**: selector de año, meses cerrados, meses abiertos con asientos y asientos por contabilizar. Los doce
  meses se muestran como tarjetas con su estado (Cerrado, Por contabilizar, Abierto, Sin asientos).
- **Revisión antes del cierre**: todos los asientos contabilizados, cada asiento cuadra, el Balance cuadra y el mes
  tiene asientos. Los borradores y pendientes se listan con un enlace al Libro Diario de ese mes para contabilizarlos.
  Un mes sin movimiento se cierra solo si se marca «cerrarlo vacío». Los meses anteriores abiertos se avisan sin bloquear.
- **Cierre**: muestra el Balance de Comprobación que se guardará, notas opcionales y confirmación antes de cerrar.
- **Mes cerrado**: fecha, usuario, asientos, totales, notas y el Balance guardado. La reapertura pide un motivo
  (mínimo 5 caracteres) y confirmación; queda registrado quién reabrió y por qué. Con el ejercicio cerrado no se reabre.

## Seguridad

- El token de sesión se guarda en `sessionStorage` (se borra al cerrar la pestaña). Una respuesta 401 cierra la sesión local.
- `index.html` se entrega con Content-Security-Policy estricta: solo scripts, estilos y conexiones del mismo origen,
  sin código ni estilos en línea, y sin incrustarse en otros sitios.
- Los textos de la API se insertan como texto, nunca como HTML.
- El servidor solo publica `index.html` y archivos `.js`, `.css`, `.svg`, `.png`, `.ico` y `.woff2` de esta carpeta;
  no publica pruebas, documentación ni archivos fuera de ella.

Nota: `annual-close-preview.js` agrega su estilo con un elemento `<style>`, que la política bloquea. Al integrarlo en su
pantalla se pasará a una hoja de estilos externa.

## Contabilidad › Cierre anual

Ruta `contabilidad/cierre-anual[/AAAA]`. Muestra ingresos, gastos y resultado; la revisión previa (meses con asientos sin cerrar, con enlaces a Cierre mensual; borradores o pendientes, con enlace al Diario; descuadres; Balance anual; ejercicio vacío; enero siguiente cerrado si se pide la apertura); los asientos que se generarán con cuenta, glosa, Debe y Haber; la opción de generar la apertura del ejercicio siguiente; notas y confirmación. La confirmación envía la `revision` de la vista previa: si el libro cambió, la pantalla recarga la vista previa y lo avisa. Un ejercicio cerrado muestra fecha, usuario, resultado, notas, los asientos registrados y el Balance anual previo al cierre. No hay reapertura del ejercicio desde la pantalla. Reglas puras en `annual-close-form.js`.
