# Modo mantenimiento — Modalidad 2

**Decisión del propietario:** usuarios bloqueados, acceso ADMIN para verificación y escrituras operativas temporalmente bloqueadas.

Este modo **no borra ni migra datos**. No toca Firestore documentalmente, no restaura copias, no cambia contraseñas y no modifica `auth_links`.

## Qué bloquea

| Capa | Comportamiento durante el mantenimiento |
| --- | --- |
| Frontend (`VITE_MAINTENANCE_MODE=true`) | Cartel de mantenimiento para usuarios; acceso discreto ADMIN; cartel y opción de cerrar sesión para usuarios con sesión abierta tras cargar el nuevo frontend. |
| API Express/Vercel (`MAINTENANCE_MODE=true`) | Sólo rutas públicas de autenticación/estado; APIs operativas exigen ADMIN; escrituras operativas responden `503 MAINTENANCE_READ_ONLY`. |
| Navegador | Se instala la barrera de escritura Firestore incluso en Production. |
| Firestore Rules | `firestore.maintenance.rules`: **mismas lecturas** que las reglas normales y **escrituras operativas denegadas**, incluso para ADMIN. |
| Sesiones ya abiertas | El ruleset de mantenimiento impide que una versión antigua del cliente siga escribiendo directamente en Firestore. |

### Escrituras técnicas que se conservan

Son imprescindibles para entrar, renovar sesión y cerrar sesión. No permiten modificar datos operativos:

- `/cuentas/{uid}`: sólo `ultimoAcceso`, `tokenValidAfter` y `requiereCambioCredenciales` de la **propia** cuenta.
- `/cuentas/{uid}/fcmTokens/*`, `/fcmTokens/*`: tokens propios; las reglas normales también permiten a ADMIN eliminar tokens de terceros.
- `/cuentas/{uid}/sesiones_revocadas/*`: revocación de la propia sesión.
- `/cuentas/{uid}/rate_limits/*`: contadores de acceso propios.
- `/push_buzones/{uid}`: buzón Web Push propio.
- `/auditLogs/*`: auditoría append-only; nunca update/delete.

**No** se conservan escrituras sobre cuadrantes, patrullas, personas, cuentas de terceros, configuración, alias, avisos, notificaciones, ausencias, solicitudes, matrículas, respaldos ni documentos firmados.

Las pestañas que ya tenían cargada una versión anterior no se recargan automáticamente: pueden seguir mostrando la interfaz anterior y las lecturas existentes siguen permitidas por las reglas. Las reglas de mantenimiento son necesarias para bloquear sus escrituras operativas; debe avisarse a los usuarios de que recarguen o cierren la aplicación. El endpoint de estado es de diagnóstico y no actualiza por sí solo el cliente antiguo.

Para facilitar la verificación, las lecturas de cuadrantes, sus servicios y patrullas en el cliente de mantenimiento no mezclan la caché local con resultados del servidor: si una consulta falla, llega sólo de caché o contiene escrituras pendientes, se informa del problema y no se presentan esos resultados como confirmados. La caché existente no se borra. Esto no valida por sí solo todos los demás tipos de datos ni sustituye la comprobación con datos reales.

## Activación

**No activar ni publicar** hasta que la suite del emulador oficial y una comprobación real de acceso ADMIN/usuarios hayan pasado.

### 1. Aplicación (Vercel)

Configurar en el proyecto de Vercel (Production):

```text
VITE_MAINTENANCE_MODE=true
MAINTENANCE_MODE=true
```

`VITE_MAINTENANCE_MODE` se evalúa en el **build** de Vite. `MAINTENANCE_MODE` se evalúa por petición en la función serverless. Tras cambiarlas, **redesplegar**.

### 2. Reglas Firestore

Publicar `firestore.maintenance.rules` mediante el workflow `Publicar y verificar reglas Firestore`:

- Ejecución manual: `confirmar=PUBLICAR_REGLAS` y `mantenimiento=MANTENIMIENTO`.
- O bien definir la variable de repositorio `MAINTENANCE_MODE=true` para que los despliegues automáticos de reglas usen el ruleset de mantenimiento.

El script `scripts/deployFirestoreRules.mjs` compila antes de publicar y verifica después que el contenido publicado coincide exactamente con el archivo local. Para mantenimiento, el workflow comprueba además que el archivo generado está actualizado, sin regenerarlo silenciosamente.

**Precaución:** un push a `main` que cambie los archivos indicados en el workflow puede publicar reglas automáticamente si hay credenciales configuradas, incluso sin ejecución manual. No fusionar ni hacer push a `main` hasta haber completado las verificaciones y autorizado la publicación.

## Desactivación (vuelta a la normalidad)

1. Poner `VITE_MAINTENANCE_MODE=false` y `MAINTENANCE_MODE=false` en Vercel y **redesplegar**.
2. Ejecutar el workflow de reglas con `mantenimiento=NORMAL` (o poner la variable de repositorio `MAINTENANCE_MODE=false` antes de un push que despliegue reglas).
3. Confirmar que `/api/maintenance/status` devuelve `enabled: false` y que las reglas publicadas corresponden a `firestore.rules`.

## Validación local

```bash
npm run lint
npm run build
npm run test:maintenance
npm run test:maintenance:rules
npm run test:rules
npm run test:rules:emulator   # requiere Java + Firebase CLI
```

`tests/maintenanceRules.test.ts` verifica localmente que:

- Las lecturas del ruleset de mantenimiento son idénticas a las normales.
- Toda escritura operativa queda en `if false`.
- Sólo existen las excepciones técnicas enumeradas.
- `/cuentas/{uid}` no conserva la rama administrativa de actualización.

## Reversibilidad y seguridad

- No hay migración, borrado ni restauración asociada.
- `firestore.rules` permanece intacto y es el estado normal.
- `firestore.maintenance.rules` se genera desde `firestore.rules`; si cambia el ruleset normal, se regenera y se vuelve a validar.
- El script `scripts/generateMaintenanceRules.mjs --check` falla si el ruleset de mantenimiento está desactualizado.
- El workflow publica siempre el ruleset seleccionado explícitamente o por variable; nunca inventa éxito sin credencial.
- La suite `tests/firestore.maintenance.emulator.test.mjs` está incluida al comienzo de `test:rules:emulator`, ejecutado por el job de CI con Java 21 y Firebase CLI; sólo una ejecución exitosa acredita su resultado. El sandbox local de desarrollo no dispone de Java; por tanto, esa validación dinámica debe ejecutarse en CI antes de activar el mantenimiento en producción.
