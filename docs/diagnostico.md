# Diagnóstico de la configuración

```powershell
npm run doctor
```

Revisa la configuración local y explica cómo corregir cada problema. No modifica nada.
Sale con código 1 si hay errores, así que también sirve antes de arrancar en un servidor
(`npm run doctor && npm run api:start`). Para obtener el resultado como JSON: `npm run doctor -- --json`.

| Sección | Qué revisa |
| --- | --- |
| Archivo .env | Que exista y que no esté guardado como «UTF-8 with BOM» (Node no ve la primera variable) |
| Configuración | `NODE_ENV`, `API_PORT`, `API_HOST` fuera de localhost |
| Base de datos | Formato de `DATABASE_URL` y conexión real; explica puerto cerrado, host inexistente, contraseña, base inexistente, SSL y tiempo agotado. Nunca muestra la contraseña |
| Migraciones | Compara `supabase/migrations` con el registro de Supabase (`supabase_migrations.schema_migrations`) y comprueba que existan todas las tablas que crean las migraciones |
| Usuarios y sesiones | `API_SESSION_TTL_HOURS`, `API_ALLOW_SIGNUP` (prohibido en producción), `API_BEARER_TOKEN` obsoleto, si hay usuarios y si quedan empresas sin titular |

La API usa las mismas reglas al arrancar: un valor que el diagnóstico marca como error
(por ejemplo `API_SESSION_TTL_HOURS=12g` o `API_ALLOW_SIGNUP=TRUE`) también impide iniciar `npm run api:dev`.
