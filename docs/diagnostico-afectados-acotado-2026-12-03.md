# Diagnóstico acotado de seis afectados — 2026-12-03

## Alcance

Corrige `scripts/diagnosticoA9UsSoloLectura.mjs` para diagnosticar **sólo** los seis
casos comunicados: PARRES, GALLEGO, LEON_SALAS, MIRA, GIMENEZ y RAMOS, en este orden.
La salida los identifica únicamente como `afectado_1` … `afectado_6`.

No se ha ejecutado contra producción. No se ha modificado ninguna cuenta,
documento, identidad Auth, UID, vínculo, contraseña ni proveedor. No se han
desplegado reglas ni se ha integrado ni desplegado código.

## Límite técnico de Firebase Auth

La API pública de Identity Toolkit no ofrece una lectura individual de usuarios
por UID mediante GET. Sus métodos de consulta son POST (`getAccountInfo` /
`accounts:lookup`) y la descarga masiva (`downloadAccount` /
`accounts:batchGet`) es un barrido. Tampoco se utiliza `firebase auth:export`.

Por tanto:

- **Firestore sí se verifica en vivo**, con GET de documentos exactos.
- **Auth no se presenta como verificado en vivo.** El diagnóstico exige un
  snapshot local mínimo de los UID declarados y marca expresamente:
  `authVerificadoEnVivo: false` y
  `diagnostico: RESUELTO_EN_SNAPSHOT_DECLARADO`.
- Si no existe un snapshot puntual previo y verificado, **hay que detenerse**.
  No se sustituye por un barrido, una exportación completa ni un sondeo POST.
- Las banderas `passwordConfigured`, `googleLinked`, `disabled`, etc. son
  **declaraciones del snapshot**, no comprobaciones en vivo.
- Esto no declara a ningún usuario recuperado ni acredita acceso real.

## Entradas privadas

Las dos entradas deben estar fuera del repositorio:

1. `manifiesto.json`:

```json
{
  "projectId": "startup-sanctuary-sln7n",
  "casos": [
    { "caso": "PARRES", "cuentaUid": "UID_CUENTA_1" },
    {
      "caso": "GALLEGO",
      "cuentaUid": "UID_CUENTA_2",
      "authUids": ["UID_AUTH_CANDIDATO"],
      "authUidsCompletos": true
    },
    { "caso": "LEON_SALAS", "cuentaUid": "UID_CUENTA_3" },
    {
      "caso": "MIRA",
      "cuentaUid": "UID_CUENTA_4",
      "authUids": ["UID_A", "UID_B"],
      "authUidsCompletos": true
    },
    { "caso": "GIMENEZ", "cuentaUid": "UID_CUENTA_5" },
    { "caso": "RAMOS", "cuentaUid": "UID_CUENTA_6" }
  ]
}
```

- `cuentaUid` es obligatorio y debe ser el UID exacto del documento
  `cuentas/{uid}`, no un nombre ni un apellido.
- `authUids` es opcional, admite como máximo dos candidatos por caso y sólo se
  usa si no existe identidad Auth con el UID directo de la cuenta.
- Si se necesita `auth_links`, `authUidsCompletos: true` es una certificación
  expresa de que la lista declarada es completa. Sin ella, el caso queda
  `NO_RESUELTO` y **no se consulta ningún `auth_links`**: un único vínculo
  entre una lista incompleta no sería inequívoco.
- Si el snapshot no contiene el UID directo ni se declaran candidatos, el
  resultado es `NO_RESUELTO_SIN_REGISTRO_AUTH_DIRECTO_EN_SNAPSHOT`; no se
  afirma que la identidad Auth no exista.
- Se rechazan cuentas o candidatos duplicados entre casos.

2. Snapshot Auth mínimo. Puede prepararse desde una transcripción privada de
   los registros Auth exactos consultados por UID en la consola administrativa,
   fuera de chats y de Git:

```json
{
  "projectId": "startup-sanctuary-sln7n",
  "records": [
    {
      "localId": "UID_AUTH_EXACTO",
      "email": "correo técnico privado",
      "disabled": false,
      "passwordConfigured": 1,
      "googleLinked": 0,
      "phoneLinked": 0,
      "otherProvider": 0
    }
  ]
}
```

El preparador local elimina el correo y guarda SHA-256, longitud y flags:

```bash
node scripts/prepararSnapshotAuthAfectados.mjs \
  --censo-afectados=/ruta/privada/manifiesto.json \
  --entrada=/ruta/privada/auth-declarado.json \
  --salida=/ruta/privada/auth-snapshot.json
```

El snapshot no puede contener UID ajenos a los seis casos, duplicados ni más de
18 registros. La salida se crea con modo `0600` y no se sobrescribe.

## Comando exacto del diagnóstico (tras revisión y autorización)

Desde la raíz del repo en Cloud Shell, autenticado con la cuenta autorizada:

```bash
node scripts/diagnosticoA9UsSoloLectura.mjs \
  --afectados \
  --censo-afectados=/ruta/privada/manifiesto.json \
  --auth-snapshot=/ruta/privada/auth-snapshot.json
```

No usar `--modo-operador`, `--confirmo-operador`, `--precheck-b`, `--unidad` ni
invocar el script sin `--afectados`: esos flujos están retirados y abortan.

## Consultas y máximo de lecturas

Cada consulta remota es `GET https://firestore.googleapis.com/v1/.../documents/<colección>/<id>`
con el ID exacto. No hay paginación ni listados.

| Recurso | Lecturas por caso | Máximo seis casos |
|---|---:|---:|
| `cuentas/{cuentaUid}` | 1 | 6 |
| `personas/{personaId}` | 0..1 | 6 |
| `auth_links/{authUid}` | 0..2 | 12 |
| **Total teórico** | **1..4** | **24** |

El lector cachea cada documento exacto: si varios casos comparten `personaId`,
esa persona se lee una sola vez, por lo que el total real puede ser menor. En la
prueba sintética de seis casos con persona compartida, el total fue **7**
(6 cuentas + 1 persona), no 12. La lectura 25 se bloquea antes de emitirse. No
hay llamadas a Identity Toolkit, `accounts:batchGet`, `accounts:lookup`,
`auth:export` ni endpoints de escritura.

## Resolución de identidad

1. Si `auth_links` no se necesita porque existe Auth con
   `Auth.localId === cuentas.uid`, se resuelve por **UID directo** y no se
   consulta `auth_links`.
2. Si no, se exige `authUidsCompletos: true` y se consultan sólo los `authUids`
   declarados. Debe existir exactamente un vínculo válido (`cuentaUid`
   coincide) y activo. Cero, varios o contradictorios producen `NO_RESUELTO` o
   `AMBIGUO`. Un candidato inexistente no contradice un único vínculo válido.
3. El UID del vínculo debe existir en el snapshot Auth. Si no, queda
   `NO_RESUELTO_IDENTIDAD_AUTH_AUSENTE`.
4. Nunca se elige el primer resultado ni se atribuye identidad por nombres o
   apellidos compartidos.

## Salida y anonimización

- Sólo booleanos, enums cerrados, índices de fallback y contadores.
- Prohibidos y bloqueados: correos completos (incluidos `grupo.local`,
  `portal.local` y `portal.es`), UID, nombres, apellidos y usernames.
- La puerta de anonimización se ejecuta **antes** de imprimir. Si falla,
  `main().catch` sólo emite el error acotado, sin resultado diagnóstico.
- Los errores de red/HTTP/JSON no interpolan respuesta, UID, token ni datos.

## Pruebas

```bash
node scripts/diagnosticoA9UsSoloLectura.mjs --selftest
node --test scripts/__tests__/diagnosticoAfectadosSoloLectura.test.mjs
node --test scripts/__tests__/prepararSnapshotAuthAfectados.test.mjs
```

Casos cubiertos con datos sintéticos: UID directo correcto; vínculo
único/activo/correcto; duplicados y contradictorios bloqueados; cuenta sin
identidad Auth declarada; apellidos compartidos sin selección incorrecta;
ausencia de barridos y escrituras; anonimización obligatoria; fallo cerrado ante
HTTP, JSON inesperado y documento no esperado; presupuesto de 24 lecturas;
rechazo de snapshots ajenos/duplicados; y transformación de correos a hash.

## Resultados de verificación de esta corrección

- `node scripts/diagnosticoA9UsSoloLectura.mjs --selftest`: **exit 0**,
  `SELFTEST OK`; 12 GET de documentos exactos en la fixture; máximo 24;
  `sinRed: true`, `sinProduccion: true`, `sinEscrituras: true`.
- `node --test scripts/__tests__/*.test.mjs`: **27/27 pruebas superadas**,
  incluidas las de preparador, UID directo, `auth_links` único/duplicado/
  contradictorio, candidatos no certificados, apellidos compartidos,
  anonimización, fail-closed, presupuesto, caché, host/método/endpoint y
  ausencia de barridos/escrituras.
- `node --modo-operador --confirmo-operador` y `--precheck-b`: **bloqueados**
  con exit 1 antes de invocar `gcloud`.
- `node --check` de ambos scripts: **OK**.
- `npm test`: **ejecutado y superado** en la validación final de FASE 5
  (`.tmp-audit/fase5-npm-test.log`, exit 0). Esta sección describía un intento
  inicial en un sandbox sin dependencias; no refleja el estado final. Las
  pruebas nuevas de los scripts usan `node:test`, sin dependencias externas,
  y también se ejecutaron completas (27/27).

## Pendiente antes de uso real

- Revisión y autorización expresa del propietario.
- Completar el manifiesto y el snapshot privado con UID exactos.
- Ejecutar en Cloud Shell por el administrador.
- No pegar la salida en Git si se altera manualmente; la salida automática ya
  es anónima. Cualquier comprobación de acceso real es una fase posterior.
