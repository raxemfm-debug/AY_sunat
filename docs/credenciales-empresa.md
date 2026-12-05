# Certificado digital y Clave SOL por empresa

Cada empresa guarda su propio certificado digital (PFX/P12) y su usuario y Clave SOL secundarios.
El servidor los usa para firmar y enviar comprobantes de **esa** empresa; nunca se devuelven por la API.

## Cómo se protegen

- **Cifrado de sobre (AES-256-GCM).** Cada credencial se cifra con una clave de datos aleatoria propia;
  esa clave se cifra con la clave maestra `CREDENTIALS_MASTER_KEY`. En la base solo queda texto `aysv1:<id-clave>:…`.
- **Atado a la empresa.** El cifrado incluye el ID de empresa y el tipo de credencial como datos autenticados:
  si alguien copia el texto cifrado a otra empresa, no se puede descifrar.
- **Tablas privadas** (`private.company_credentials`, `private.company_credential_events`): sin acceso para
  `anon`/`authenticated` y con RLS activado. El historial es inmutable y no contiene secretos.
- **Permisos:** titular y administrador suben o borran (`credentials:manage`); contador y facturador solo ven el estado
  (`credentials:read`); consulta no ve nada. Quien no es miembro recibe 404.
- **Validación al subir:** contraseña correcta, clave privada RSA que corresponde al certificado, certificado vigente.
  Se avisa si vence en menos de 30 días o si el RUC de la empresa no aparece en el titular.

## Configurar la clave maestra

```bash
npm run credentials:keygen
```

Copia la línea `CREDENTIALS_MASTER_KEY=…` a tu `.env` y guárdala en un gestor de contraseñas.
**Si se pierde, las credenciales guardadas no se pueden recuperar** (habrá que volver a subirlas).
En producción la API no arranca sin esta clave. `npm run doctor` revisa que sea válida.

## Cambiar (rotar) la clave maestra

1. Genera una clave nueva con `npm run credentials:keygen`.
2. En `.env`: pon la nueva en `CREDENTIALS_MASTER_KEY`, un ID nuevo en `CREDENTIALS_KEY_ID` (por ejemplo `k2`)
   y la anterior en `CREDENTIALS_PREVIOUS_KEYS=k1:<clave-anterior>`.
3. Ejecuta `npm run credentials:rotate`: vuelve a cifrar todo con la clave nueva sin tocar los secretos.
4. Cuando `npm run doctor` indique que todas usan la clave activa, quita `CREDENTIALS_PREVIOUS_KEYS`.

## Uso al emitir

- Firma: certificado de la empresa; si no tiene, el del servidor (`SUNAT_CERT_PATH`) si está configurado.
  Con varias empresas en producción, deja `SUNAT_CERT_PATH` vacío para que cada una firme solo con el suyo.
- Envío: Clave SOL de la empresa. En beta, sin Clave SOL guardada se usa el usuario de pruebas `MODDATOS`.
  En producción se rechaza el envío (`422 SOL_CREDENTIALS_MISSING`).
- Las antiguas columnas `sol_user_encrypted`, `sol_pass_encrypted` y `cert_alias` de `public.companies` ya no se usan.
