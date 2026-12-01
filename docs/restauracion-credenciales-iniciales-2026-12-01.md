# DIAGNÓSTICO TÉCNICO — Restauración del acceso original (apellido + rol1/rol2) para todos los usuarios

**Fecha:** 2026-12-01 (UTC) · **Naturaleza:** diagnóstico y preparación. **CERO operaciones sobre cuentas reales ejecutadas.** Sin despliegue, sin merge, sin acceso a producción.
**Orden del propietario:** «RECUPERAR EL ACCESO ORIGINAL PARA TODOS LOS USUARIOS» (2026-12-01).
**Etiquetas de fiabilidad:** [Acreditado] verificado en código/repositorio · [Pendiente] requiere la ejecución RO del propietario en producción.

---

## 0. Resumen para el propietario

**Sí es técnicamente posible** devolver a TODOS los Rol 1 y Rol 2 (y a los administradores, según la decisión que indiques) el acceso con las credenciales originales —`apellido normalizado + rol1|rol2` como identificador y **la misma combinación como contraseña**— **sin eliminar ni recrear cuentas, sin cambiar UID, sin tocar históricos, cuadrantes, servicios ni solicitudes**, y **sin Service Account ni claves IAM nuevas**.

La clave: el servidor de la app **no** tiene credenciales privilegiadas (Zero-IAM), pero **tú, como propietario**, puedes ejecutar una única operación de importación sobre Firebase Authentication con **tu propio token OAuth2** (Cloud Shell, como en la fase B1): `accounts:batchCreate` con `allowOverwrite: true`. Ese parámetro sobrescribe **solo** la contraseña de la identidad cuyo `localId` coincide con el UID histórico de la cuenta —el UID se conserva— o crea la identidad **ausente** con ese mismo UID. Nada se borra, nada se recrea, ningún UID cambia.

**Lo que NO he ejecutado:** nada sobre producción ni sobre cuentas reales. He preparado la herramienta, las pruebas (20/20 sintéticas) y este informe. **La aplicación sobre cuentas reales espera tu autorización expresa** (punto 5 de tu orden).

---

## 1. Cómo funcionaba el acceso original [Acreditado]

Verificado en el código (`server/adminPasswordResetService.ts`, `src/utils/credencialesHelper.ts`, `src/utils/authIdentifierHelper.ts`, `src/services/seedService.ts`):

- **Identificador inicial** = apellido normalizado + `rol1` (ROL 1) o `rol2` (ROL 2), derivado del apellido de la ficha `personas.nombre` (campo `nombre`, nunca el alias libre). Normalización: NFD, sin diacríticos, minúsculas, alfanumérico.
- **Contraseña inicial** = **la misma combinación** (mecanismo histórico de primera activación, cambio obligatorio en el primer acceso).
- **Primer acceso**: `requiereCambioCredenciales=true` → la aplicación fuerza el cambio a contraseña personal (≥ 12 caracteres) antes de cualquier función. Cualquier uso de la inicial queda inválido tras ese cambio.
- **Identificador técnico** en Firebase Auth: `<identificador>@grupo.local`. El usuario escribe solo su identificador; la app construye los candidatos técnicos.
- **Administradores**: identidades históricas `admin1@grupo.local` / `admin2@grupo.local` (o `arquero@grupo.local`); su contraseña inicial de aprovisionamiento fue **aleatoria y se desconoce** — no eran `apellido+rol`. Decisión tuya qué hacer con ellos (ver §6).

## 2. Qué rompió ese acceso y por qué hoy no sirve "como antes" [Acreditado]

- **B1** (ejecutada por ti, no acreditada aquí): importó contraseñas **históricas históricas** (hashes SHA256_V1/PBKDF2/scrypt de `/cuentas`) a Firebase Auth con `allowOverwrite=false`. Cuentas cuya contraseña inicial **ya había sido cambiada** importaron el hash de la contraseña **cambiada**, no la inicial. → Hoy esas cuentas NO entran con la inicial.
- **B2** (no ejecutada/acreditada): activación individual del remanente NO_HASH con contraseña temporal aleatoria.
- **Cuentas sin identidad** (nunca importadas): jamás pudieron entrar tras el paso a Auth.
- **Mecanismo de activación inicial (B) y restablecimiento administrativo (A)** implementados en esta sesión (commit `9590d2c`, PR #10, CI verde): B cubre **solo nunca-activadas**; A requiere `FIREBASE_SERVICE_ACCOUNT_JSON` (tu orden de activación de 2026-12-01) — **no cabe en el requisito actual de «sin nueva cuenta de servicio»** para la recuperación masiva. A se mantiene disponible como mecanismo individual de panel (tu punto 3), pero **no es la vía de restauración pedida ahora**.

## 3. ¿Es posible restablecer la inicial sin eliminar ni recrear? — **SÍ** [Acreditado]

### 3.1 Mecanismo técnico

Para cada cuenta Rol 1/Rol 2 (y admin según decidas), un único registro de importación:

```
POST identitytoolkit.googleapis.com/v1/projects/<proyecto>/accounts:batchCreate
Authorization: Bearer <token OAuth2 del PROPIETARIO>     ← gcloud auth print-access-token
{
  "allowOverwrite": true,           ← clave: sobrescribe contraseña, conserva localId (UID)
  "hashAlgorithm": "PBKDF2_SHA256", "rounds": 100000,
  "users": [{ "localId": "<UID histórico de /cuentas>", "email": "<apellido><rolN>@grupo.local",
              "passwordHash": "<PBKDF2(inicial, sal aleatoria CSPRNG)>", "salt": "<base64 16 B>", ... }]
}
```

- **`localId` = UID histórico de `/cuentas`** ⇒ UID conservado (Firebase conserva el UID al sobrescribir por `localId`).
- **`allowOverwrite=true`** es la única diferencia respecto a B1 (`false`): necesaria y suficiente para sobrescribir la **contraseña** de identidades existentes. No toca `customClaims`, no borra, no recrea, no cambia el email salvo en el caso "renombrada autorizada" (§4.4).
- **Identidad ausente** (p. ej. nunca importadas): la misma llamada **la crea** con `localId = UID histórico` ⇒ vínculo `/cuentas`–Auth intacto, cero duplicados (si el email técnico ya está ocupado por otra identidad, Firebase rechaza esa cuenta y el planificador la excluye antes: `EMAIL_TAKEN_OTHER_UID`).
- **Hash elegido**: PBKDF2-SHA256, 100 000 rondas, sal CSPRNG de 16 bytes por cuenta — no reutiliza sales históricas; verificable (roundtrip comprobado en prueba R-12).
- **Sesiones previas invalidadas** y **cambio obligatorio** en el próximo acceso: tras importar, el propio proceso escribe en `/cuentas/{uid}` únicamente `requiereCambioCredenciales=true` y `tokenValidAfter=<ahora>` (monótono). Nada más de `/cuentas` se toca; `username`, `email`, `rol`, `tipoServicio`, `personaId`, `activo`, históricos: **intactos**.
- **`auth_links`**: si la identidad se crea y falta el vínculo, se crea `auth_links/{firebaseUid}` (`PASSWORD_LOCAL`, `cuentaUid=uid`, `technicalEmail` canónico) con guarda `mustNotExist` ⇒ **cero sobrescrituras**; si existe, **no se toca** (salvo rebase de email autorizado: solo `technicalEmail`).
- **Coste**: 0 € (Spark). **Sin Service Account.** **Sin claves IAM en Vercel ni en Git.** Se ejecuta donde ya ejecutaste B1 (Cloud Shell / terminal local con `gcloud auth login`). El servidor de la app NO recibe ninguna credencial privilegiada nueva.

### 3.2 Qué NO es posible (límites honestos)

- Desde **este sandbox** no puedo alcanzar Google ni tener tu token: la aplicación sobre producción la inicias tú (o Cloud Shell), nunca yo en remoto. Esto es deliberado y se mantiene.
- No existe una vía "desde el panel de la app" para esto sin Service Account; el panel sigue limitado al restablecimiento individual A.
- Cuenta cuya **persona vinculada no existe o no tiene empleo ROL 1/ROL 2** → no derivable sin inventar: se identifica y se excluye (`NO_PERSONA` / `NO_DERIVATION`).
- Dos cuentas Rol 1/Rol 2 activas que derivan **el mismo identificador** (mismo apellido normalizado y rol en cualquier unidad) → **ambiguas**; no toca ninguna hasta tu decisión (`AMBIGUOUS_CANDIDATE`).
- **Renombradas**: identidad cuyo email ≠ `apellido+rol` (caso de la cuenta U.S. renombrada): excluidas por defecto; revertibles a la inicial solo con tu orden explícita `--incluir-renombradas` (cambia el email técnico de Auth y `auth_links.technicalEmail`; **no** cambia `cuentas.username` visible ni ningún maestro).

## 4. Matriz de preservación y exclusiones (fail-closed)

| Dato / activo | ¿Se modifica? | Cómo se preserva |
|---|---|---|
| UID Firebase Auth | **No** | `localId` = UID histórico al sobrescribir o crear |
| Identificadores existentes (`cuentas.username`, histórica) | **No** | No se escribe ese campo |
| Email técnico en Auth | Solo en "renombrada autorizada" | Vuelve a `<apellido><rolN>@grupo.local`; vínculo actualizado SOLO en ese caso |
| `auth_links` / vínculos históricos | Unicamente creación si faltaba (guarda mustNotExist) o rebase técnico en renombradas autorizadas | Nunca se borran ni reasignan |
| `personaId`, rol, unidad, tipoServicio | **No** | - |
| Cuadrantes, servicios, solicitudes, permutas, históricos | **No** | La operación no contiene ese código ni datos |
| Separación U.G./U.S. | **Respeta** | El algoritmo es idéntico por unidad; la suite cubre U.G. y U.S. (R-11) sin diferenciar reglas |
| Mecanismos actuales de login | **Funcionales** | Google (si estuviera habilitado para algún perfil), cambio de contraseña, Aviso DP v4 — sin cambios |
| Cuentas inactivas (`activo=false`) | **No** | `INACTIVE_ACCOUNT` excluida siempre |
| Cuentas Rol 1/Rol 2 que derivan el mismo identificador | **No** | `AMBIGUOUS_CANDIDATE` excluidas hasta decisión tuya |
| Email destino ya ocupado por otra identidad Auth | **No** | `EMAIL_TAKEN_OTHER_UID`; Firebase rechazaría la importación; se excluye antes |
| Administradores | **No por defecto** | `ADMIN_DECISION`; requieren `--admin-mode` (ver §6) |
| Contraseñas/Temporales | Nunca en Git, logs, auditoría ni informe compartible | Solo un informe privado (modo 600) con los temporales CSPRNG de admins, una vez |

## 5. Lo que he preparado en el repositorio (listo para tu revisión)

- `scripts/restaurarCredencialesIniciales.ts` — orquestador en dos fases, fail-closed:
  - `--fase=diagnostico`: **solo lectura** (Firestore + Auth), verifica el respaldo privado si se pasa `--backup-dir`, genera en consola un **resumen anonimizado** y un plan detallado en fichero privado (modo 600) **fuera de Git** con huella SHA-256 anti-alteración.
  - `--fase=aplicar-restauracion`: exige `--confirmar-restauracion` + `--plan-in=<plan>` + `--backup-dir` válido (manifiesto SHA-256) + huella del plan intacta. Aplica **cuenta a cuenta** con errores individuales reportados (sin detener las demás, sin tocar las fallidas). Invalida sesiones y fuerza cambio en el primer acceso.
- `tests/restauracionCredencialesIniciales.test.ts` — **20/20 PASS** en datos sintéticos: derivación, renombradas (por defecto y con autorización), ambigüedad, inactividad, email ocupado, admins (csprng/ninguno), roundtrip PBKDF2, anti-alteración del plan, abort sin confirmación, abort con respaldo inválido, cero red en aborts.
- `npm test` completo: **código 0** (incluye la nueva suite), lint `tsc` limpio.
- Herramienta de restauración ejecutable por ti en Cloud Shell con **cero Service Account**.

## 6. Decisiones que necesito de ti (antes de aplicar)

1. **Administradores**: ¿qué hacemos con sus identidades? Elige una:
   - (a) `--admin-mode=identifier`: contraseña = su identificador histórico (`admin2`, `arquero`…) + cambio obligatorio. Coherente con "como al principio", pero **credencial trivialmente adivinable hasta el primer cambio** — no lo recomiendo para admins.
   - (b) `--admin-mode=csprng`: contraseña **temporal CSPRNG única por admin** (≥ 16 caracteres), entregada una sola vez en el informe privado, cambio obligatorio al entrar. **Recomendado.**
   - (c) `--admin-mode=ninguno`: los admins no se tocan en esta restauración (siguen dependiendo del restablecimiento A individual).
2. **Renombradas** (la cuenta U.S. renombrada): ¿las incluyo con `--incluir-renombradas` (el email técnico vuelve a `apellido+rol`)? Por defecto **no**.
3. **Ambigüedades**: el diagnóstico listará las cuentas que derivan el mismo identificador. Para cada una, tu decisión (p. ej. cuál conserva el identificador y cuál lo recibe con sufijo pactado — yo no invento sufijos).
4. **Respaldo previo**: exige el directorio privado con manifiesto verificado (el mecanismo ya existente `--fase=diagnostico` del orquestador de recuperación lo crea). Sin respaldo válido, la aplicación se detiene.
5. **Confirmación expresa**: tras revisar el plan (cuentas/motivos), tu autorización literal para ejecutar `--fase=aplicar-restauracion --confirmar-restauracion`. Hasta entonces, nada toca producción.
6. **Admin principal (Arquero)**: si su identidad no existe, la creación con UID
   histórico de `/cuentas/admin-...` NO es posible porque no hay identidad previa que conservar — misma llamada la **crearía** con un UID nuevo conservando la ficha. Indícame si quieres incluirla (entra en el mismo cupo de admins, con (b) recomendado) o dejarla fuera.

## 7. Plan de ejecución (tras tu autorización)

```
# 1) Respaldo privado ya existente o creado con el orquestador de recuperación (RO + SHA-256)
# 2) Diagnóstico (SOLO LECTURA; informe anonimizado; plan privado fuera de Git)
node scripts/restaurarCredencialesIniciales.ts --fase=diagnostico \
  --plan-out="<dir_privado_fuera_de_git>" --backup-dir="<respaldo>" [--incluir-renombradas]
# 3) Revisión del plan: cuentas/ambigüedades/exclusiones contigo, cuenta a cuenta
# 4) Aplicación SELLADA (una sola escritura por cuenta; errores individuales; informe privado)
node scripts/restaurarCredencialesIniciales.ts --fase=aplicar-restauracion \
  --plan-in="<plan.json>" --backup-dir="<respaldo>" --confirmar-restauracion \
  [--admin-mode=identifier|csprng] [--incluir-renombradas]
# 5) Verificación testigo: 1 Rol 1 U.G., 1 Rol 2 U.G., 1 Rol 1 U.S., 1 Rol 2 U.S. + 1 admin
#    Entrar con apellido+rol y contraseña inicial → forzar cambio → verificar carga de
#    cuadrante/datos propios. Nunca probar cuentas de terceros.
```

**Riesgos y mitigaciones:** cuenta fallida en importación → queda **intacta** y se reporta (las demás continúan) · plan alterado → abort sin red · respaldo inválido → abort sin red · identificación ambigua → nunca se toca · nada masivo no revisable: el plan entero se entrega cuenta a cuenta antes de aplicar.

## 8. Confirmaciones de esta fase

- [Acreditado] **Cero** operaciones sobre cuentas reales, contraseñas reales, UID, `auth_links`, roles, unidades o históricos.
- [Acreditado] **Cero** despliegues, merge, push a `main`, cambios en producción, ejecución de B1/B2/Opción B, ni lecturas remotas de producción.
- [Acreditado] Suite 20/20 PASS (sintética); `npm test` completo código 0; lint limpio.
- [Pendiente tuyo] Ejecución en producción, tras §6 y tu orden expresa.
- **Punto 3 de tu orden** (admin individual desde el panel con cambio forzado): cubierto por el restablecimiento administrativo ya implementado (PR #10, mecanismo A); la restauración propuesta fuerza el cambio a **todos** en su próximo acceso.
- **Orden previa de activación (2026-12-01)**: intacta; no se han ejecutado restablecimientos/activaciones reales; el despliegue de A sigue pendiente de tu configuración `FIREBASE_SERVICE_ACCOUNT_JSON` (u opción equivalente elegida por ti).

**No considero esta orden cumplida. El diagnóstico queda presentado; espero tu autorización expresa y tus decisiones (§6) antes de cualquier aplicación sobre cuentas reales.**
