# OPCIÓN B — Guion para la corrección del correo técnico de la identidad U.S. `US-A9-1`

**ESTADO ACTUAL: NO EJECUTADO. Este documento es preparación. La ejecución requiere
autorización expresa e independiente y la ejecuta una persona con `roles/owner` o
`roles/firebaseauth.admin` sobre el proyecto `startup-sanctuary-sln7n`.**

**Referencia interna:** `US-A9-1` = la única cuenta U.S. cuyo correo en Firebase Auth no
coincide con ningún identificador que genera el login de producción (sondeo A9:
`cuentasUsA9_noCanonico: 1`). Selección determinista; datos reales solo en el terminal
del ejecutor. Este documento no contiene correos, UIDs ni nombres.

**Alcance exclusivo:** cambiar únicamente el campo `email` de esa UNA identidad a su
correo canónico `<username_normalizado>@grupo.local` (que —verificado con
`--precheck-b`— ya figura en el campo `email` del documento `/cuentas` de la cuenta).

**Prohibido en todo momento:** conceder permisos IAM; crear Service Accounts, claves o
credenciales; costes o servicios de pago; tocar otras cuentas; B1/B2; reglas Firestore;
lógica operativa; despliegues; `main`; `/cuentas`, `/personas`, `/auth_links`; hashes,
salts, contraseñas, UIDs, proveedor de autenticación, o el vínculo `/auth_links`.

---

## Fase 0 — Precondiciones del ejecutor

- [ ] La persona ejecutora es propietaria del proyecto o tiene `roles/firebaseauth.admin`
      (concedido por la organización, no por esta operación).
- [ ] Su `gcloud` está autenticado como esa persona: `gcloud auth list` (hay una identidad
      en estado ACTIVE). No cambiar el login para esto.
- [ ] Tiene acceso a Firebase Console del proyecto y a Cloud Shell (o shell equivalente con
      `git`, `node` ≥ 18, `curl`).
- [ ] Comprueba su permiso (solo lectura, imprime únicamente un booleano):

```bash
gcloud projects test-iam-permissions startup-sanctuary-sln7n \
  --permissions=firebaseauth.users.update >/dev/null 2>&1
[ "$(gcloud projects test-iam-permissions startup-sanctuary-sln7n \
  --permissions=firebaseauth.users.update --format='value(permissions)' 2>/dev/null \
  | tr ',' '\n' | grep -c '^firebaseauth.users.update$')" -ge 1 ] \
  && echo 'firebaseauth.users.update: true' || echo 'firebaseauth.users.update: false'
```

- [ ] Debe imprimir `true`. Si imprime `false`: **detenerse**. No buscar alternativas de
      pago, credenciales privadas ni cambios IAM por cuenta propia.

## Fase 1 — Comprobaciones previas (solo lectura, en su máquina)

- [ ] Clona o actualiza el repositorio y colócate en la rama `arena/60ac3cfe-copia-ug-y-u-s-08-09-26`:

```bash
git clone --branch arena/60ac3cfe-copia-ug-y-u-s-08-09-26 \
  https://github.com/sarqsan/COPIA-UG.-Y-U.S-08-09-26.git us-a9-1
cd us-a9-1
```

- [ ] Sondeo A9 (debe mostrar exactamente una candidata):

```bash
node scripts/diagnosticoA9UsSoloLectura.mjs
```
Esperado: `cuentasUsEvaluadas: 16`, `cuentasUsA9_noCanonico: 1`, `cuentasUsA9_ningunCandidato: 1`,
`PUERTA DE ANONIMIZACIÓN: OK`. Cualquier otra cifra → **detenerse**.

- [ ] Precheck del destino (debe dar LISTO):

```bash
node scripts/diagnosticoA9UsSoloLectura.mjs --precheck-b
```
Esperado: `candidatasA9: 1`, `precheck_q4_canonicalLibreEnAuth: true`,
`precheck_q5_canonicalNoOcupadoPorOtraIdentidad: true`,
`precheck_q6_canonicalNoReferenciadoPorOtrasCuentas: true`,
`precheck_q7_canonicalTechnicalEmailEnAuthLinks: 0`, `resumen: LISTO`.
Cualquier `bloqueo:` o `resumen: BLOQUEADO` → **detenerse**.

## Fase 2 — Localización local (VALORES SOLO EN SU TERMINAL)

- [ ] Ejecuta el modo operador de la herramienta (imprime los identificadores ÚNICAMENTE
      en tu terminal; NUNCA los pegues en chats, tickets, informes ni Git):

```bash
node scripts/diagnosticoA9UsSoloLectura.mjs --modo-operador --confirmo-operador
```

- [ ] Te mostrará, únicamente para `US-A9-1`:
  - `cuenta_documentId_firestore` — documento `/cuentas/<id>` (id == UID de la identidad)
  - `localId_identidad_auth` — identificador Auth que hay que editar
  - `correo_auth_actual` — valor actual del campo `email` a sustituir
  - `correo_destino_objetivo` — `<username_normalizado>@grupo.local` (el objetivo)
  - `correo_destino_almacenado_en_cuentas` — igual al objetivo (verificado `true`)
  - `emails_destino_coinciden_canonico` — debe ser `true`
- [ ] Guarda SOLO en tu terminal (o en un fichero privado **fuera** de cualquier ubicación
      compartida, `chmod 600`) el valor `correo_auth_actual` (necesario para la reversión).
      Recuerda borrarlo en la Fase 6. **No lo pegues en ningún sistema.**

## Fase 3 — Ejecución (UNA de dos vías). Una sola escritura.

### Vía A — Firebase Console (GUI; recomendada si prefieres clics)

1. Firebase Console → **Authentication → Users** → buscador: pega `localId_identidad_auth`.
2. Abre el usuario → menú (︙) → **Editar usuario** (o icono de lápiz).
3. Sustituye **únicamente** el campo **Correo electrónico** por `correo_destino_objetivo`.
   No toques ningún otro campo (nombre, teléfono, proveedor, etc.).
4. Guardar. La consola NO modifica contraseña, hash, salt, proveedor, UID ni vínculos.

### Vía B — Una única petición auditable (recomendada si prefieres comandos)

```bash
TOKEN=$(gcloud auth print-access-token)
LOCAL_ID='<pega localId_identidad_auth de Fase 2>'
DESTINO='<pega correo_destino_objetivo de Fase 2>'
RESP=$(curl -s -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"localId\":\"${LOCAL_ID}\",\"email\":\"${DESTINO}\"}" \
  https://identitytoolkit.googleapis.com/v1/projects/startup-sanctuary-sln7n/accounts:update)
printf '%s' "$RESP" | python3 -c "import sys,json; u=json.load(sys.stdin); print('uid_coincide_localId:', u.get('localId')=='${LOCAL_ID}'); print('email_destino_aplicado:', (u.get('email') or '').lower()=='${DESTINO}'.lower()); print('deshabilitada:', bool(u.get('disabled')))"
unset TOKEN LOCAL_ID DESTINO RESP
```

- [ ] Mínimo cuerpo legal: **exactamente** `localId` + `email`. Ningún otro campo.
- [ ] El bloque imprime solo tres líneas anónimas de verificación; borra la salida.
- [ ] Si la respuesta contiene `EMAIL_EXISTS` → el destino está ocupado; **detenerse** y
      comunicar (no escribir nada más). El propio API garantiza que no se ha escrito nada.
- [ ] Si hay error HTTP distinto → no reintentar en bucle; detenerse y comunicar.

**Regla práctica de auto-reversión:** si la Fase 4.1 o la 4.3 fallan, aplica la Fase 5
**de inmediato**, antes de cualquier otra acción.

## Fase 4 — Verificación inmediata

1. [ ] Consulta el usuario editado (solo lectura) y comprueba que el email es el destino
       (imprime solo un booleano):
```bash
TOKEN=$(gcloud auth print-access-token)
LOCAL_ID='<pega localId_identidad_auth>'
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"localId\":[\"${LOCAL_ID}\"]}" \
  https://identitytoolkit.googleapis.com/v1/projects/startup-sanctuary-sln7n/accounts:lookup \
  | python3 -c "import sys,json; us=json.load(sys.stdin).get('users',[]); u=us[0] if us else {}; print('un_unico_usuario:', len(us)==1); print('email_es_destino:', (u.get('email') or '').lower()=='<pega correo_destino_objetivo en minúsculas>'); print('deshabilitada:', bool(u.get('disabled')))"
unset TOKEN LOCAL_ID
```
2. [ ] Vuelve a ejecutar el sondeo A9 en el repo:
```bash
node scripts/diagnosticoA9UsSoloLectura.mjs
```
   Esperado: `cuentasUsA9_noCanonico: 0` y `cuentasUsA9_ningunCandidato: 0`.
   (El `--precheck-b` dejará de aplicar: ya no hay candidata A9 — comportamiento esperado.)
3. [ ] Prueba funcional: **la persona afectada** inicia sesión con su contraseña habitual
       (sin cambios). Si aparece `PASSWORD_CHANGE_REQUIRED`, sigue el flujo existente.
4. [ ] Sin cambios en `/cuentas`, `/personas`, `/auth_links`, reglas ni lógica operativa
       (no se ha ejecutado ninguna escritura allí; `/auth_links` y `/cuentas` intocados).

Si 4.1 o 4.3 fallan → **Fase 5 ya**.

## Fase 5 — Reversión (solo si la verificación falla)

- [ ] Una única escritura con el MISMO endpoint; solo se devuelve el `email` al valor original
      que guardaste en la Fase 2 (`correo_auth_actual`):

```bash
TOKEN=$(gcloud auth print-access-token)
LOCAL_ID='<pega localId_identidad_auth de Fase 2>'
ORIGINAL='<pega correo_auth_actual de Fase 2>'
RESP=$(curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"localId\":\"${LOCAL_ID}\",\"email\":\"${ORIGINAL}\"}" \
  https://identitytoolkit.googleapis.com/v1/projects/startup-sanctuary-sln7n/accounts:update)
printf '%s' "$RESP" | python3 -c "import sys,json; u=json.load(sys.stdin); print('uid_coincide_localId:', u.get('localId')=='${LOCAL_ID}'); print('email_original_restaurado:', (u.get('email') or '').lower()=='${ORIGINAL}'.lower())"
unset TOKEN LOCAL_ID ORIGINAL RESP
```

- [ ] Repite la verificación 4.1 con el email original; repite el sondeo A9 (debe volver
      a `cuentasUsA9_noCanonico: 1`).
- [ ] Si la reversión falla: **detenerse**. No repetir el comando en bucle; no improvisar.
      Comunicar circunstancia; el estado resultante (correo canónico aplicado) mantiene
      a la cuenta funcional y vinculada; nunca hay un estado con dos correos o ninguno.

## Fase 6 — Cierre

- [ ] Borra el fichero/nota con `correo_auth_actual` y cualquier salida con valores
      (`history` si procede: `history -c` en esa shell si anotaste algo).
- [ ] Registro interno de la incidencia: fecha, "correo técnico de US-A9-1 regularizado",
      resultado (OK / revertido). **Sin** correos, UIDs ni nombres.
- [ ] Comunicar al operador (sin valores): "ya puede iniciar sesión con su contraseña habitual".

## Anexo — Efectos y preguntas frecuentes

- **¿Afecta a otras cuentas?** No. Una única identidad; el resto intocadas.
- **¿Invalida sesiones existentes?** No. Las reglas y el vínculo operan por UID.
- **¿Cambia la contraseña?** No. Hash/salt/proveedor intactos.
- **¿Requiere despliegue o cambios de código?** No.
- **¿Costes o servicios de pago?** No.
- **¿Qué se ve en la auditoría?** Un único `accounts:update` administrativo sobre esa identidad.
- **¿Y si el operador no recuerda su contraseña?** Independiente de esta operación; flujo habitual de recuperación/cambio de contraseña (que tras esta corrección sí funcionará).

---

*Guion preparado y verificado para `US-A9-1`. Ninguna instrucción de este documento
autoriza por sí sola la ejecución: esta orden la concede únicamente una autorización
expresa adicional.*
