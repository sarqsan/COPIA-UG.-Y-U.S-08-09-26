# Comprobaciones para el propietario antes de poner en marcha los cambios

**Estado:** rama de trabajo, no fusionada ni desplegada. Las pruebas son sintéticas; aún no se ha comprobado la configuración real. No borrar usuarios, cuentas ni datos, ni ejecutar restauraciones masivas. No pegar secretos, contraseñas ni tokens en el chat.

## Primero, sin cambiar nada

1. Entra en Firebase Console con la cuenta propietaria. En **Configuración del proyecto → General**, comprueba si el proyecto de la aplicación es `startup-sanctuary-sln7n`.
2. Abre **Firestore Database** y comprueba qué base contiene las colecciones actuales de la aplicación. La configuración de esta rama señala la base nombrada `ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13`; confirmar que es la base real, no asumirlo ni crear otra.
3. En **Authentication → Users**, comprueba que tu usuario administrador está ahí y anota su UID Firebase. No tiene por qué coincidir con el identificador interno de la cuenta. Se facilitó `admin-1-uid`, pero también aparece en pruebas sintéticas, así que no lo consideramos verificado. Confirma también que el proveedor **Email/Password** está habilitado en Authentication → Sign-in method.
4. En Vercel, localiza el proyecto que despliega este repositorio y consulta en Settings → Environment Variables si ya existe `FIREBASE_SERVICE_ACCOUNT_JSON` para el entorno correspondiente. Comprueba solo su existencia y entorno; no copies su contenido al chat. También revisa los nombres `FIREBASE_PROJECT_ID` y `FIRESTORE_DATABASE_ID`, si están definidos, y que coincidan con las comprobaciones anteriores. No modifiques ni sustituyas aún ninguna variable ni claves que ya funcionen.

Dime únicamente si coinciden proyecto y base, si existe la variable de credencial de servidor, y si puedes confirmar tu UID; no necesito su contraseña ni ninguna clave. No se pudo comprobar tu proyecto Vercel con la conexión actual: la consulta anterior devolvió acceso denegado.

## Alternativa gratuita en preparación

El propietario ha decidido conservar el nivel gratuito, sin activar facturación ni crear claves privadas. Esta rama prepara un servidor Zero-IAM que usa el ID token del usuario y las reglas de Firestore si no hay credenciales Admin. Sigue en pruebas; no equivale funcionalmente al modo Admin ni implica que esté listo para producción.

La consulta y confirmación de acuerdos se han probado en Zero-IAM solo con emulador y dependen de las reglas nuevas, no verificadas en producción. La aprobación transaccional y restauración siguen bloqueadas en Zero-IAM. El restablecimiento administrativo de contraseñas y la revocación inmediata global también necesitan privilegios Admin. La prueba de navegador con emulador comprueba acceso U.G./U.S. y algunas restricciones, no las reglas ni los datos reales. Hay que diseñar y comprobar una alternativa segura para los flujos críticos antes de abrir el servicio. Si el entorno ya tiene credenciales Admin, su mera presencia selecciona ese modo salvo que se configure explícitamente `FIREBASE_AUTH_MODE=zero-iam`; no cambiar variables reales sin verificar y coordinar.

No cambies `AUTH_SESSION_SECRET`, `CSV_HMAC_SECRET` ni otras claves existentes sin revisar las consecuencias; la rotación puede impedir leer datos cifrados o validar constancias anteriores.

## Mantenimiento y puesta en marcha

La exclusividad real del mantenimiento todavía no está verificada. Antes de publicar nada hay que coordinar las variables servidor y cliente, el UID exacto y las reglas de la base correcta; no publiques el archivo de reglas genérico pensando que limita el acceso al propietario. Véase `docs/MAINTENANCE_MODE.md`. No activar/desactivar mantenimiento ni publicar reglas por separado sin acordar el orden y disponer de un plan de vuelta atrás.

Cuando hayas dado tu visto bueno al detalle de los cambios y autorizado fusión y despliegue, habrá que verificar primero acceso propietario y bloqueo de otros usuarios en mantenimiento, y después probar acceso de usuarios y funciones con cuentas autorizadas. No haremos pruebas que cambien contraseñas reales sin tu autorización. Las cuentas desactivadas, suspendidas, duplicadas o con identidad ambigua necesitan revisión; no se deben arreglar borrando usuarios.

## Acceso sencillo desde la ficha

En la rama, la ficha de una persona con una única cuenta vinculada permite escribir una nueva contraseña y pulsar **Guardar contraseña**. La contraseña elegida queda como contraseña de acceso sin exigir otro cambio automático. Las identidades existentes se verifican y preservan; si no hay identidad, se intenta una primera activación solo tras las comprobaciones del servidor. En caso de duplicados, conflictos o errores se detiene y se muestra el problema. Requiere contraseña de 12 caracteres con mayúscula, minúscula, número y símbolo, servidor Admin configurado y cuenta activa. No garantiza acceso si la cuenta está suspendida o la identidad no puede resolverse.

Las operaciones de Firebase Auth y Firestore no forman una sola transacción: ante fallo o corte de conexión puede haber cambios parciales. Si el resultado no se confirma, revisar el acceso y el estado antes de reintentar. Los tests actuales usan datos sintéticos y mocks; falta una prueba de extremo a extremo con Firebase Auth y la configuración definitiva.
