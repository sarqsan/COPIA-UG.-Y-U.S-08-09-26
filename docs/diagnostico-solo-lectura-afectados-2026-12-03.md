# Diagnóstico de solo lectura de acceso — 2026-12-03

**Ámbito:** PARRES, GALLEGO, LEON_SALAS, MIRA, GIMENEZ y RAMOS.
**Naturaleza:** exclusivamente lectura. No se ejecuta recuperación, alta, baja,
restablecimiento de contraseña, modificación de vínculos ni escritura alguna.

## Qué comprueba

`scripts/diagnosticoA9UsSoloLectura.mjs` realiza únicamente peticiones HTTP `GET`:

- Firestore: colecciones `cuentas`, `personas` y `auth_links`.
- Firebase Auth: `accounts:batchGet` (inventario de identidades).
- Aplicación: `GET /api/availability` (estado público de disponibilidad).

Para cada uno de los seis casos devuelve, de forma anonimizada:

- Coincidencia en el censo por apellido/nombre o usuario técnico.
- Unidad (`US`/`UG`) y existencia de identidad Auth resuelta.
- Vía de resolución (`directo`, `auth_link`, `ninguna`).
- Correo canónico y candidatos heredados: coincidencia, dominio, transformaciones
  por tildes, mayúsculas, puntos o guion bajo.
- Proveedores (`password`, `google.com`), identidad deshabilitada y vínculo
  `/auth_links`.
- Cuenta activa, acceso suspendido, cambio obligatorio de credenciales y
  presencia de `tokenValidAfter`.
- Estado público de disponibilidad (`ACTIVA`, `MANTENIMIENTO`,
  `CONTINGENCIA_CUOTA`).

La salida está protegida por una puerta fail-closed: si aparece cualquier correo
o identificador real, se suprime completa. Los casos se etiquetan como
`afectado_1` … `afectado_6`; el orden es el indicado arriba y no se imprime el
apellido.

## Ejecución en Google Cloud Shell

### 1. Abrir Cloud Shell

1. Entrar en <https://console.cloud.google.com/> con la cuenta propietaria.
2. Seleccionar el proyecto **`startup-sanctuary-sln7n`**.
3. Pulsar el icono **Activar Cloud Shell** (`>_`) en la barra superior.
4. Esperar a que el terminal muestre el proyecto activo.

### 2. Preparar el repositorio

```bash
git clone https://github.com/sarqsan/COPIA-UG.-Y-U.S-08-09-26.git
cd COPIA-UG.-Y-U.S-08-09-26
git fetch origin arena/2b8e861f-copia-ug-y-u-s-08-09-26
git checkout arena/2b8e861f-copia-ug-y-u-s-08-09-26
git pull --ff-only
node --version   # requiere Node.js >= 18
node scripts/diagnosticoA9UsSoloLectura.mjs --selftest
```

Esta rama contiene el PR #17 (ampliación del diagnóstico de los seis casos).
Si el PR #17 ya está integrado en `main`, basta con:

```bash
git checkout main
git pull --ff-only
```

El `--selftest` usa una fixture sintética sin red. Debe terminar con
`SELFTEST OK` antes de consultar producción.

### 3. Autenticar y confirmar el proyecto

```bash
gcloud auth login
gcloud config set project startup-sanctuary-sln7n
gcloud config get-value project
gcloud auth list
```

Comprobaciones obligatorias:

- `gcloud config get-value project` debe devolver exactamente
  `startup-sanctuary-sln7n`.
- `gcloud auth list` debe mostrar como activa la cuenta propietaria o una
  cuenta con permisos de lectura sobre Firebase Auth y Firestore.

### 4. Ejecutar el diagnóstico de los seis casos

```bash
node scripts/diagnosticoA9UsSoloLectura.mjs --afectados
```

Para apuntar a otro despliegue de la misma aplicación:

```bash
node scripts/diagnosticoA9UsSoloLectura.mjs --afectados \
  --app-url=https://copia-ug-y-us.vercel.app
```

Otros modos disponibles (todos GET-only):

```bash
node scripts/diagnosticoA9UsSoloLectura.mjs --unidad=todas
node scripts/diagnosticoA9UsSoloLectura.mjs --precheck-b
```

`--modo-operador --confirmo-operador` imprime valores reales únicamente en el
terminal del ejecutor. **No debe usarse para compartir información ni ejecutarse
para este diagnóstico.**

### 5. Obtener el informe sin compartir credenciales

La salida es anónima por diseño. Para guardarla y revisarla antes de enviarla:

```bash
node scripts/diagnosticoA9UsSoloLectura.mjs --afectados | tee /tmp/diagnostico-afectados.txt
cat /tmp/diagnostico-afectados.txt
```

Antes de compartir:

1. Confirmar que aparece `PUERTA DE ANONIMIZACIÓN: OK`.
2. Confirmar que no hay correos, UIDs, nombres ni usuarios reales.
3. No compartir la salida de `gcloud auth print-access-token`, variables de
   entorno, `~/.config/gcloud`, capturas de Cloud Shell con tokens ni el modo
   operador.

## Permisos mínimos

La cuenta que ejecuta el script necesita únicamente:

- `firebaseauth.users.get` (o `firebaseauth.users.search`) para `accounts:batchGet`.
- `datastore.entities.get` y `datastore.entities.list` sobre la base Firestore
  `ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13`.

No requiere permisos de escritura, administración de IAM, despliegue, claves de
servicio ni acceso a secretos.

## Qué devolver

Devolver el contenido de `/tmp/diagnostico-afectados.txt`, que debe incluir:

- `disponibilidad_consulta` y `disponibilidad_modo`.
- Los seis bloques `afectado_1` … `afectado_6` con sus booleanos.
- La línea final `PUERTA DE ANONIMIZACIÓN: OK`.

Con ese resultado se puede clasificar cada caso sin modificar cuentas. Ningún
usuario se considera recuperado hasta comprobar su identidad y su acceso real.
