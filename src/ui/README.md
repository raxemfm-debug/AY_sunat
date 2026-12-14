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
| `app/api.js` | Cliente de la API con la sesión (`Authorization: Bearer`) |
| `app/dom.js` | Creación de nodos sin `innerHTML` |
| `annual-close-preview.js` | Componente de vista previa del cierre anual (se integrará en su pantalla) |

## Navegación

| Sección | Pantallas (permiso) |
| --- | --- |
| General | Inicio (`company:read`) |
| Ventas | Emitir comprobante (`cpe:emit`), Comprobantes, Envíos a SUNAT, Resúmenes y bajas (`cpe:read`) |
| Compras | Registro de compras, SIRE RVIE/RCE (`purchases:read`) |
| Contabilidad | Libros (`accounting:read`), Cierre mensual (`accounting:close_period`), Cierre anual (`accounting:annual_close`) |
| Reportes | Reportes y descargas (`cpe:read`, `purchases:read` o `accounting:read`), Preliquidación 621 (`accounting:read`) |
| Configuración | Empresa (`company:read`), Series (`series:read`), Certificado y Clave SOL (`credentials:read`), Usuarios (`members:read`) |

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
- Logo y datos comerciales para PDF y ticket: siguiente etapa (requieren guardarse en la base).

## Seguridad

- El token de sesión se guarda en `sessionStorage` (se borra al cerrar la pestaña). Una respuesta 401 cierra la sesión local.
- `index.html` se entrega con Content-Security-Policy estricta: solo scripts, estilos y conexiones del mismo origen,
  sin código ni estilos en línea, y sin incrustarse en otros sitios.
- Los textos de la API se insertan como texto, nunca como HTML.
- El servidor solo publica `index.html` y archivos `.js`, `.css`, `.svg`, `.png`, `.ico` y `.woff2` de esta carpeta;
  no publica pruebas, documentación ni archivos fuera de ella.

Nota: `annual-close-preview.js` agrega su estilo con un elemento `<style>`, que la política bloquea. Al integrarlo en su
pantalla se pasará a una hoja de estilos externa.
