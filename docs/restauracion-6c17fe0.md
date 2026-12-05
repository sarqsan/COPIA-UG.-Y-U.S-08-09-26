# Restauración a 6c17fe0: estado de trabajo

## Instrucción y límites

La base solicitada es el árbol completo del commit `6c17fe0d31537bca5789023f1c97ff930fb3bad4`, no una selección de cambios cosméticos. El propietario autoriza retirar las capas de seguridad posteriores y volver a construirlas gradualmente. La restauración **no está terminada** y el código de esta rama no debe presentarse como la versión histórica restaurada.

Salvedades expresas recuperables de la conversación: retirar el módulo y datos de matrículas; mantener la aplicación en mantenimiento y el acceso exclusivo del propietario ADMIN; conservar cuentas, identidades, vínculos y constancias e historiales existentes; mantener desactivado el bloqueo obligatorio de aviso/alias, sin promover el borrador; ocultar parcialmente los nombres para todos, incluidos administradores, con una única excepción: los cuadrantes exportados por administradores pueden llevar nombres completos. Los cuadrantes exportados por usuarios deben mantener los nombres parcialmente ocultos. El propietario recuerda otras excepciones, pero aquí no consta una lista completa y no debe inventarse. El propietario confirmó que el chat debe mantenerse retirado. La retirada de datos médicos y del login Google existe en la aplicación o en su historia; eso no demuestra por sí solo que sea la lista completa de excepciones solicitada por el propietario.

La ocultación es de presentación y salida, no una modificación ni sustitución de los nombres guardados. La excepción de exportación no autoriza nombres completos en las pantallas de administración ni en las vistas previas. Las salidas de usuarios y de rol desconocido deben ser restrictivas; las operaciones deben seguir usando los identificadores internos originales. Deben revisarse también nombres breves, alias coincidentes con nombres reales, textos históricos, opciones, mensajes y metadatos, sin deducir identidad a partir de etiquetas enmascaradas.

No borrar ni modificar datos reales, migrar ni sobrescribir cuentas para hacer encajar la versión vieja. La solicitud de retirar matrículas no autoriza a borrar otros datos o historiales. Los datos históricos de matrículas no deben exponerse por volver al código antiguo; el tratamiento efectivo de los datos existentes debe distinguirse de la retirada del módulo.

## Evidencias

- Se restituyó un comportamiento concreto del acceso de `6c17fe0`: el primer cambio de credenciales no bloquea a una cuenta ADMIN, mientras sigue bloqueando a un usuario con cambio pendiente. Se aplica coherentemente al cliente, al inicio de sesión y a la API, sin alterar el indicador ni modificar contraseñas o vínculos. Se verificaron los flujos de login, activación y cambio voluntario con identidades sintéticas; las pruebas unitarias, la compilación, TypeScript y el ensayo aislado han pasado. **Consecuencia:** una contraseña inicial de ADMIN podría seguir siendo válida hasta que se cambie; no se debe desplegar sin comprobar antes que el acceso de mantenimiento esté restringido al propietario.
- Esta modificación no retira por sí sola el resto de capas posteriores ni constituye una restauración integral. En la rama se ha integrado control de mantenimiento por UID Firebase verificado y cuenta ADMIN activa en login y API; sin UID o sin Zero-IAM se bloquea. Hay reglas de propietario preparadas para el UID facilitado y un generador con comprobación de coincidencia. Pruebas sintéticas de la API, reglas y E2E han pasado en CI; nada se ha publicado y el vínculo real del UID no se ha verificado. No se han modificado cuentas ni reglas de producción.
- `docs/inventario-comparativo-6c17fe0.md` enumera los 279 archivos distintos entre el commit histórico y la base de esta rama. Es un inventario comparativo, no una relación definitiva de eliminaciones de un candidato: dicho candidato todavía no existe.
- Se repitieron `npm test` en el árbol de trabajo y el ensayo aislado limitado: ambos finalizaron correctamente. El ensayo aislado continúa comprobando mantenimiento por rol con una identidad sintética; la exclusividad del propietario se comprobó por separado en CI con emulador y E2E, no en producción.

- Entre `6c17fe0` y la base de la rama hay 279 archivos distintos. El histórico sin cambios compiló en una copia aislada, pero su suite de pruebas falló en dos expectativas de horas (7,5 frente a 7). Los cálculos anteriores no están validados para los datos actuales.
- El `firestore.rules` histórico permite accesos públicos y borrados, y el login histórico puede buscar por nombres y crear o vincular cuentas. Sustituirlos literalmente incumpliría las salvedades de mantenimiento y conservación de identidades.
- Se probó otra copia aislada del árbol histórico con `App`, autenticación y mantenimiento actuales: TypeScript informó dependencias y contratos ausentes. Al incorporar servicios, utilidades, constantes, backend y tipos actuales, siguieron 37 líneas de errores, incluyendo chat, matrículas, ausencias médicas, credenciales y pruebas históricas.
- `scripts/ensayar-restauracion-6c17fe0.sh` reproduce un candidato temporal desde fuentes del commit histórico y superpone la infraestructura actual de identidad y mantenimiento y varios componentes necesarios para compilar. Sustituye la configuración Firebase por un proyecto sintético, no hereda credenciales ni variables, no sirve el frontend ni despliega, y destruye la copia al terminar. El candidato supera TypeScript, la compilación, 15 pruebas de mantenimiento con almacén sintético y la prueba de guardias de publicación/importación/edición. Antes de incorporar más adaptaciones de privacidad se midieron 68 archivos históricos de `src` idénticos, 66 sustituidos y 10 retirados; el candidato actual incorpora adaptaciones adicionales y archivos posteriores. Es una mezcla de integración aún incompleta, no la restauración lista, ni una validación de reglas reales o exclusividad del propietario.
- Se revisó nuevamente el ensayo con configuración sintética, copia de pruebas y recursos actuales y compilación previa: de 70 comandos de pruebas unitarias ejecutados independientemente, 64 pasaron y seis fallaron. Dos fallan por diferencias presentes en el código histórico: reintroducción de terminología que la suite actual excluye y ausencia del visor de consumo en Configuración. Tres comparan la configuración ficticia con identificadores/configuración de producción y una requiere que la copia esté dentro de un repositorio Git; estos cuatro fallos no prueban un defecto funcional del ensayo. No se ejecutaron E2E ni pruebas de emulador, y esta medición no prueba que funcionen los datos ni el acceso reales. Se detectaron capturas con datos personales en `public` histórico: el ensayo usa `public` e `index.html` actuales, sin incorporar esas capturas ni configuración real.
- La medición detallada figura en `docs/inventario-ensayo-6c17fe0.md`: solo siete archivos de `src` difieren del árbol de trabajo actual, mientras que 97 archivos históricos se han sustituido o modificado y se han añadido 35. Por tanto el ensayo está esencialmente basado en la versión actual y **no cumple por sí mismo el objetivo de volver a la base funcional y de seguridad de 6c17fe0**. Copiar este ensayo a la rama no resolvería la solicitud.
- Se probó una reversión más amplia de 12 servicios históricos dentro de una copia aislada sin ejecutarlos ni conectarlos a Firestore. El diagnóstico reproducible `bash scripts/ensayar-restauracion-6c17fe0.sh --contratos-historicos` devuelve 43 errores TypeScript: entre otros, firmas incompatibles con las pantallas y la sesión actuales, utilidades de respaldo ausentes, funciones de credenciales incompatibles, dependencia `xlsx` no instalada y referencia al chat retirado. Esto muestra trabajo real pendiente, no justifica incorporar esos servicios sin adaptación.
- Además, `getSolicitudesCambio` histórico puede reescribir documentos de Firestore automáticamente al leer si la caché local tiene un estado considerado más avanzado, y el gestor histórico de cuentas incluye borrados físicos. Restaurar esos archivos literalmente podría modificar o borrar datos existentes, incluso antes de una acción expresa del usuario, en contradicción con la conservación exigida. El flujo antiguo de documentos de cambio también silencia fallos de escritura. Estas diferencias necesitan adaptadores y pruebas de no alteración; no se ha ejecutado ninguno contra datos reales.
- `personalDisplayPrivacy.ts` contiene una política de etiquetas enmascaradas, incluidos nombres cortos y alias que podrían coincidir con nombres. Está integrada en varias vistas de cuadrantes, listados y formularios de personal/cuentas, y en los generadores Excel principales U.G./U.S. Las pruebas sintéticas cubren vistas concretas, colisiones de etiquetas en un selector U.S. y libros reabiertos. Esto aún no acredita privacidad global: faltan otras pantallas, datos libres y salidas, y asegurar la autorización del lado servidor.
- El commit posterior `93d92e1` documenta la retirada del login Google visible y del OCR/módulo de matrículas. El árbol `6c17fe0` también contiene chat y código de datos médicos. No se debe confundir la existencia de esos cambios con una decisión comprobada sobre todas las excepciones previas.
- Se retiró el experimento que mostraba nombres históricos completos al ADMIN. Se integró la máscara en vistas de cuadrantes, partes de los listados/formularios y campos directos de nombre en patrullas; los selectores de patrullas incluyen ordinales para distinguir etiquetas iguales sin cambiar IDs. Pruebas sintéticas de render de los modales de detalle, creación y sustitución no modifican las identidades. Esto no cubre búsquedas, interacciones completas, textos libres de motivos, observaciones y detalles de auditoría que pueden contener nombres, ni otras pantallas como conciliación Excel. Nombres de usuario derivados de apellidos y metadatos también pueden contener identificadores. No se debe afirmar que toda la aplicación cumpla la excepción.
- En los Excel principales de U.G. y U.S., solo la descarga explícita ADMIN solicita nombres completos; otras opciones y previsualizaciones reciben etiquetas parcialmente ocultas. Se ocultan notas libres de patrulla en la salida no privilegiada. Las pruebas reabren los libros generados con datos sintéticos, pero no cubren todos los textos y metadatos de todas las rutas. **La comprobación ADMIN de estos generadores es un indicador suministrado por el cliente, no una autorización de servidor**: no basta por sí sola para garantizar que un usuario manipule el cliente y no obtenga nombres que ya recibió por otros medios. Deben revisarse API, Firestore y el mecanismo de exportación antes de publicar.
- Las copias Excel de diligencias U.G./U.S. ahora enmascaran los nombres de participantes y administrador con independencia del rol; omiten motivo libre, detalles en notas y contenido de firma, y se identifican como copias con datos parcialmente ocultos. No cambian las constancias guardadas. Las pruebas reabren libros sintéticos, incluidas notas y la opción ADMIN, pero no demuestran que otros campos arbitrarios o metadatos estén libres de identificadores. Debe evaluarse la adecuación de estas copias para su uso administrativo o jurídico; no confundirlas con los originales. En edición U.S. se evita introducir el nombre en el motivo automático y se oculta el texto libre histórico de ausencia en el modal.
- Se adaptaron vistas de diligencias y solicitudes y el selector U.S. para mostrar etiquetas parciales; en colisiones se muestran ordinales manteniendo los IDs originales. El TXT se marca como copia informativa, sin motivo libre ni nombres completos; el renderizado sintético no modifica las constancias. En formularios de ausencias U.S. el motivo original solo se sustituye mediante acción explícita; si no, el servicio conserva su lectura más reciente. El selector y otras pantallas siguen pudiendo mostrar texto libre no auditado, así que no se acredita privacidad global.
- El reinicio masivo de solicitudes de ausencia U.S. se bloquea en el servicio y se oculta en el cliente durante mantenimiento, antes de leer o escribir; esto no bloquea otros clientes o la API privilegiada y no cubre todas las operaciones históricas.
- En formularios modificados, cambiar el nombre requiere una acción explícita; en ausencia de reemplazo se conserva el valor anterior sin guardar la máscara. El formulario de persona conserva también el teléfono anterior. Estas comprobaciones de renderizado y funciones puras no sustituyen pruebas interactivas completas de creación, edición y concurrencia.
- El propietario proporcionó un UID de Firebase Authentication y confirmó que procede de Firebase. No se ha conectado ni validado contra el proyecto o sus vínculos reales. `scripts/ownerMaintenanceRules.mjs` prepara únicamente en memoria un prototipo que añade comparación del UID a las 120 concesiones de las reglas de mantenimiento, sin ampliar las condiciones previas ni escribir o desplegar reglas. La prueba estática con identidad sintética y casos de inyección pasa; la prueba del emulador se ejecutó correctamente en CI con propietario vinculado, otro ADMIN, usuario y anónimo, aunque no se ejecutó localmente. No aplicar este prototipo a producción antes de comprobar el vínculo real, la API, el inicio/renovación de sesión y un plan de recuperación de acceso.
- En producción, las reglas y variables vigentes no se han verificado y no se ha demostrado acceso exclusivo. El código nuevo no está desplegado: se requiere coordinar `VITE_MAINTENANCE_MODE`, `MAINTENANCE_MODE`, `MAINTENANCE_OWNER_FIREBASE_UID` y `firestore.owner-maintenance.rules`, verificar que el UID Firebase corresponde a la cuenta ADMIN activa y ensayar un plan de recuperación. No publicar sin aprobación.
- La publicación de cuadrantes y la edición manual U.S. se han habilitado en la rama. La importación masiva de personal y el reinicio masivo U.S. siguen bloqueados; la conciliación de Excel utiliza fichas existentes sin importarlas ni reescribir cuentas.

## Siguiente implementación

1. Partir del árbol histórico completo en aislamiento, excluir matrículas y conectar explícitamente el flujo de sesión y el backend compatibles con las cuentas actuales; limitar las diferencias posteriores al mínimo indispensable para las excepciones. Decidir separadamente las excepciones históricas que no pueden recuperarse sin preguntarlas.
2. Verificar la exclusividad del propietario en cliente, API y Firestore; un control solo de rol ADMIN no basta si hay más administradores. Evitar revocaciones o cambios de cuentas sin verificar el plan y su impacto.
3. Revisar todas las escrituras y operaciones antiguas con datos sintéticos: cuentas, vínculos, cuadrantes e históricos; mantener bloqueada la importación masiva de personal según la decisión del propietario y revisar la conciliación con fichas existentes. Ninguna migración de datos en esta fase.
4. Implementar y probar la regla de nombres en las pantallas y salidas, incluidos los formularios sin guardar datos enmascarados, nombres cortos, alias iguales a nombres, copias/impresiones y libros Excel completos U.G. y U.S. Verificar contenido serializado y todas sus hojas: completo solo en la exportación de cuadrante del ADMIN y parcialmente oculto en la del usuario. Los archivos generados para otros fines o destinatarios no heredan automáticamente la excepción. Revisar el acceso a los datos en API/Firestore: una máscara de pantalla no es cifrado ni impide inspeccionar datos entregados al cliente.
5. Ejecutar compilación y pruebas unitarias y emuladas completas, incluidas sesiones antiguas, no ADMIN, propietario, accesos por API y reglas, además de los flujos recuperados. Resolver explícitamente la discrepancia histórica de horas; no alterar expectativas sin fundamento.
6. Solo después, y con copia recuperable y controles efectivos comprobados, preparar el despliegue. No activar reglas antiguas ni quitar el mantenimiento. No confundir verificaciones sintéticas con comprobaciones de producción.

### Comprobación de emulador en CI

La ejecución sintética de CI sobre `dd02372` completó la suite oficial de reglas Firestore, incluida la prueba nueva de propietario vinculado, otro ADMIN, usuario, anónimo y cuenta de propietario desactivada o degradada. El E2E normal pasó 10 pruebas; el E2E de mantenimiento falló 4: dos esperaban un nombre completo que ahora se enmascara en pantalla y dos detectaron que la API devolvía 503 al intentar resolver en Firestore una identidad que las reglas ya denegaban. Se corrigió la validación de UID después de verificar la firma y antes de consultar la cuenta, conservando después la comprobación de ADMIN activo, y se actualizaron las pruebas de interfaz para comprobar el identificador de patrulla y la ausencia del nombre completo. La prueba sintética de login y TypeScript pasan tras la corrección. La nueva ejecución completa de CI sobre `1132e89` finalizó correctamente, incluyendo lint, build, pruebas unitarias, reglas en emulador y E2E normal y de mantenimiento: https://github.com/sarqsan/COPIA-UG.-Y-U.S-08-09-26/actions/runs/47378991476. Ninguna de estas pruebas valida el UID, las reglas o el despliegue real.

- Se recupera en `ausenciasService.ts` la lectura del historial completo de `6c17fe0` en páginas de 500, sin escribir en Firestore y sin reemplazar la caché con las páginas parciales si falla alguna. En caso de fallo se conserva el mecanismo previo de caché, que puede estar desactualizada o incompleta. La prueba sintética cubre 1001 documentos, empates de fecha, vacío y fallo; la consulta con fechas iguales también ha pasado en el emulador de CI ([ejecución](https://github.com/sarqsan/COPIA-UG.-Y-U.S-08-09-26/actions/runs/47380960236)). Al volver a leer el historial entero pueden aumentar las lecturas y la facturación frente al límite anterior; la paginación no reduce el número total de documentos leídos. La consulta histórica y la nueva siguen excluyendo documentos sin `fechaComunicacion`; las páginas no constituyen una instantánea transaccional ante modificaciones concurrentes.

### Nueva instrucción: operación de cuadrantes y patrullas en mantenimiento

El propietario solicita poder cambiar y nombrar servicios y patrullas durante mantenimiento. Se mantiene la restricción de acceso al UID propietario; no se autoriza a otros ADMIN únicamente por su rol. Se adaptó la edición U.S. con comprobación transaccional de conflictos y conservación de campos no editados, y la publicación sin sincronizar ni reescribir personas/cuentas. En CI se verificaron sintéticamente la edición U.S., publicación U.G. desde Excel, publicación U.S. con una compensación, edición U.G. y creación de patrullas. La importación masiva y el reinicio masivo U.S. siguen bloqueados. Siguen pendientes ensayos adicionales de concurrencia entre días, métricas, fallos y fuentes U.S.; no se han desplegado ni se ha verificado el acceso real.

- En mantenimiento se ha impedido que la recuperación automática de ausencias escriba registros reconstruidos en Firestore. La lectura de imaginarias para publicar U.S. requiere datos confirmados del servidor y no recurre a caché; las ausencias históricas reconstruidas siguen necesitando revisión de frescura y completitud. Los cambios de esta sección no están desplegados.

El propietario confirmó expresamente que durante el mantenimiento solo él debe poder entrar; el resto de administradores permanece bloqueado. En la ejecución sintética de CI https://github.com/sarqsan/COPIA-UG.-Y-U.S-08-09-26/actions/runs/47387370385 pasaron compilación, pruebas unitarias, reglas de propietario y 13 E2E de mantenimiento, incluida una compensación U.S. modificada concurrentemente que bloquea la publicación, seguida de una publicación correcta. No se ha probado ni modificado la configuración o los datos reales.

### Conservación de solicitudes e importación de personal

Se ha eliminado la escritura automática que `getSolicitudesCambio` podía ejecutar al leer un estado local más avanzado. Una comprobación estática impide reintroducir llamadas directas a operaciones de escritura Firestore en esa función; no verifica llamadas indirectas ni sustituye pruebas de integración o concurrencia. **Sigue pendiente:** la lectura y las suscripciones pueden preferir o devolver caché antigua, conservar solicitudes ausentes de los resultados y aceptar resultados parciales; la creación puede silenciar errores de persistencia. No se acredita así la frescura ni integridad completa del flujo de solicitudes.

Por decisión del propietario, no se adaptará ni ejecutará la importación masiva de personal en esta regresión si se preservan cuentas y usuarios. Permanece bloqueada en mantenimiento. La preservación se ha comprobado en operaciones concretas con datos sintéticos, pero no se ha verificado exhaustivamente para toda la aplicación ni inspeccionado el estado real; no se propone una migración.

### Avances adicionales sobre los cinco puntos

1. Se ha recuperado el objeto Git de `6c17fe0` para comparar directamente. Los generadores/validadores principales U.G. y U.S. revisados conservan su lógica histórica; los cambios observados en esos archivos son comentarios o terminología. Esto no equivale a una revisión completa de todos los servicios ni a una restauración integral.
2. En mantenimiento, el listado y la suscripción de pendientes de cambios del panel solo presentan resultados confirmados por el servidor; ante falta de confirmación se avisa en vez de presentar la caché como dato vigente. La resolución administrativa empieza leyendo el documento del servidor. Una creación en mantenimiento solo se publica localmente y notifica tras confirmar su escritura. Estas medidas no hacen atómica la resolución completa: aún deben protegerse las carreras entre leer, cambiar servicios y guardar la resolución, y revisar los demás filtros/suscripciones. La generación U.S. exige ahora datos confirmados y detecta algunas discrepancias históricas, con las limitaciones descritas al final de este documento.
3. Para preservar constancias existentes mientras se estudia su archivo y concurrencia, las reglas preparadas de mantenimiento deniegan actualizar la raíz de aceptación, y la API en mantenimiento pausa el registro de nuevas constancias con un mensaje claro. No se ha publicado ni migrado nada; la protección requiere desplegar ambos componentes coordinadamente y no controla escrituras privilegiadas fuera de esas reglas. Fuera de mantenimiento sigue pendiente el diseño de archivo transaccional del registro antiguo.
4. El modal de auditoría de patrullas deja de mostrar y buscar en detalles y motivos libres, que pueden contener nombres; mantiene el dato guardado intacto y muestra responsable parcialmente oculto. Pruebas de render y búsqueda usan datos sintéticos. Esto no acredita privacidad global ni elimina datos de las respuestas de servidor.
5. El conector Vercel rechazó la consulta de proyectos por permisos/ámbito del token; no se ha podido verificar el proyecto ni sus variables. Siguen pendientes la comprobación del UID real y reglas efectivas y el plan de recuperación; no se modificó la configuración real.

En generación U.S. durante mantenimiento se ha añadido lectura directa de ausencias confirmadas en servidor y validación de datos mínimos. Si los indicios históricos recuperados para el periodo contienen una aprobación sin documento confirmado, se detiene la generación y se solicita revisión, sin modificar esos datos; una solicitud rechazada en el servidor no se reactiva desde caché. Las pruebas unitarias cubren vacío, discrepancia, rechazo y datos incompletos; el E2E prepara una ausencia sintética aprobada. La reconstrucción sigue pudiendo ser incompleta, y los cambios simultáneos entre simulación y publicación aún no se verifican de forma atómica: esta mejora **no demuestra** la integridad total del histórico ni cierra el punto.

La ejecución sintética de CI sobre `3d045c0` pasó compilación, pruebas unitarias, reglas de Firestore y E2E normal y de mantenimiento: https://github.com/sarqsan/COPIA-UG.-Y-U.S-08-09-26/actions/runs/47394915225. Incluye la generación U.S. con una ausencia aprobada sintética y la lectura de pendientes frente a una caché contradictoria. No verifica el histórico real ni la concurrencia de ausencias al publicar.

También se han ocultado nombres, motivos y valores libres en la tabla de auditoría general y en detalles/listado de patrullas; las búsquedas ajustadas utilizan las etiquetas visibles. El historial almacenado no se modifica. Como consecuencia no se pueden consultar esos detalles libres desde estas pantallas hasta disponer de una presentación segura; siguen pendientes el resto de pantallas, las salidas y la autorización de acceso a datos.

### Verificación adicional antes de publicar U.S. y privacidad en administración

En mantenimiento, la simulación U.S. conserva una huella de las ausencias utilizadas. Antes de publicar se relee y compara la fuente confirmada; además, los documentos de ausencias aprobadas incluidas se vuelven a leer dentro de la misma transacción que crea los servicios. Si una de ellas ha cambiado o desaparecido, se rechaza la publicación sin escribir el cuadrante. La prueba sintética compara mapas con distintos órdenes y el E2E modifica una ausencia entre la simulación y la publicación. **Límite:** esta transacción comprueba los documentos conocidos; una ausencia nueva o una previamente no aprobada podría cambiar entre la consulta de la colección y el commit. También sigue pendiente demostrar la completitud de los históricos y las demás fuentes del generador. No se trata de una garantía de instantánea global.

Se enmascararon las etiquetas de personas, identidades y administradores en el panel y en la ficha de persona, incluidas las referencias U.G., y se ocultan allí textos libres de motivos, notas y auditoría; se conservan los datos originales y los identificadores de las operaciones. La cobertura sintética renderiza ambas pantallas. Es una reducción de la información visible, no una revisión completa de todas las pantallas ni una protección de datos ya entregados al cliente.

### Constancias: ruta privilegiada

El almacén Firebase Admin pasa a guardar la raíz anterior íntegra en el historial y registrar la nueva constancia dentro de una transacción, junto con la actualización que ya hacía sobre la cuenta. Los IDs del historial no dependen del reloj. La prueba de emulador con una raíz heredada sin historial, dos instancias concurrentes y un error de serialización pasó en CI sobre `0c4d4ea`: https://github.com/sarqsan/COPIA-UG.-Y-U.S-08-09-26/actions/runs/47399674091. Una transacción fallida no debe dejar escrituras parciales. Se pueden generar copias redundantes en el historial; se prioriza conservar el registro completo, incluidos campos históricos no conocidos.

**Pendiente:** la ruta Zero-IAM y las reglas normales siguen permitiendo actualizar una raíz anterior sin archivar su contenido de manera atómica. Este cambio no elimina ese riesgo ni protege de otros escritores privilegiados. La pausa de constancias en mantenimiento sigue siendo necesaria y no debe levantarse hasta resolver y probar ambas rutas y sus reglas conjuntamente.

En el intento de recuperar las denominaciones antiguas `SEGURIDAD` y `SEGURIDAD 12H` para leer plantillas, la prueba de regresión de terminología falló: la aplicación actual prohíbe ese término en fuente y compilado salvo su clave técnica. Se retiró el intento, sin saltarse la prueba. La incompatibilidad permanece pendiente de decidir y resolver junto con esa restricción; no se ejecutó ninguna importación. El fallback histórico de valores desconocidos a U.G. también requiere revisión antes de habilitar importaciones.

### Petición de retirada de Zero-IAM y cartel de sincronización

El propietario ha pedido retirar Zero-IAM, revisar todos los commits posteriores a la base y eliminar lo que no sirva. Tras completar el historial Git, `docs/inventario-commits-posteriores-6c17fe0.md` enumera los 168 commits alcanzables y sus archivos; esto es un inventario, no una revisión funcional final ni una decisión automática por commit. Zero-IAM llegó con `a39b445` y otros commits posteriores lo integraron en login, cuentas, API, proyecciones, reglas y pruebas. La base histórica usa Firebase Auth cliente y un servidor distinto; sustituir de golpe rompería contratos actuales de cuentas, además de que el acceso exclusivo de mantenimiento depende de verificar la identidad Firebase. La eliminación completa sigue pendiente, no se ha desplegado y requiere probar una ruta alternativa con cuentas sintéticas antes de retirar estas dependencias.

En el panel ADMIN, durante mantenimiento se oculta el aviso global de sincronización y el botón de reintento, se evita lanzar esa sincronización en el cliente (también las llamadas forzadas) y se suprime el cartel global de lista vacía. Se mantiene el aviso de lectura realmente fallida y los errores operativos: quitar el cartel no repara automáticamente un rechazo real de Firestore. La sincronización sigue existiendo fuera de mantenimiento mientras se prepara su sustitución; no se han borrado proyecciones ni datos. El cartel de mantenimiento indica ahora acceso reservado al propietario. Las pruebas locales de tipos, compilación, suite completa y omisión sin peticiones pasan; E2E y emulador deben comprobarse en CI.

### Sustitución de Zero-IAM: ensayo inicial

Se ha separado el contexto de petición del archivo de almacén Zero-IAM y preparado un modo de ensayo con Firebase Admin SDK para autenticar mediante el ID token actual y leer las cuentas por UID directo o vínculo histórico, sin modificarlos. El modo `FIREBASE_AUTH_MODE=admin-sdk` exige configuración de Admin SDK; si falta, no recurre silenciosamente ni a Zero-IAM ni a memoria. Las pruebas locales pasan y CI incorpora un E2E de mantenimiento con Admin SDK y Firestore emulado. El ensayo no acredita la configuración de producción ni garantiza la compatibilidad de todas las funciones, cuentas y vinculaciones reales.

**Importante:** esta descripción correspondía al ensayo inicial; posteriormente se retiró la selección automática de Zero-IAM. Aún permanece código dependiente en rutas, proyecciones, pruebas y reglas. No activar ni desplegar el modo alternativo sin verificar configuración y pruebas: el Admin SDK accede a Firestore con privilegios del servidor y no está limitado por las reglas de cliente. Se mantienen los controles de acceso de mantenimiento y las reglas de cliente; sigue pendiente sustituir y ensayar flujos completos, y luego retirar el modo anterior.

El ensayo de mantenimiento con Admin SDK y datos sintéticos finalizó correctamente en CI para `1ab86bb`: https://github.com/sarqsan/COPIA-UG.-Y-U.S-08-09-26/actions/runs/47405021730. Incluye acceso reservado y operaciones de cuadrantes y patrullas; no prueba configuración ni datos reales. Se aisló el puerto de cada ensayo y se corrigió el cierre del proceso de pruebas, que había causado una colisión y un fallo previo. Se amplía ahora la prueba al acceso ordinario U.G./U.S.; sigue sin ser una retirada completa del código o del modo anterior.

En el primer ensayo de acceso ordinario con Admin SDK entraron los cuatro perfiles U.G./U.S. sintéticos, pero la suite falló en un test que mantenía el puerto anterior fijo. También se detectó que faltaban lecturas administrativas de cuentas y vínculos en ese almacén: se añadieron sin modificar los documentos y se amplía el ensayo para exigir respuesta del estado de cuentas. El resultado de CI de esta corrección está pendiente.

### Retirada del arranque Zero-IAM en esta rama

El servidor ya no selecciona Zero-IAM ni vuelve a él automáticamente si falla Admin SDK. En producción exige Admin SDK y no utiliza memoria como sustituto. El cliente sigue enviando su identidad Firebase existente y el servidor resuelve la cuenta directa o su vínculo, sin migrar cuentas. Las pruebas unitarias y la compilación pasan localmente; CI está pendiente para esta versión.

**Condición de despliegue:** si el entorno real no tiene configurado Firebase Admin SDK con acceso al proyecto y a la base correcta, esta versión responderá con un error de configuración y la API no arrancará. No se ha podido comprobar esa configuración real. Además, Admin SDK elude las reglas de cliente: comprobar las autorizaciones del servidor y mantener reglas exclusivas del propietario durante mantenimiento sigue siendo imprescindible. No desplegar ni fusionar hasta confirmar las condiciones y los flujos pendientes.

**Retirada parcial, no total:** la implementación anterior, sus rutas específicas, proyecciones y suites siguen en el repositorio y las pruebas antiguas aún pueden inyectarla explícitamente; ya no es seleccionada por el arranque normal. Faltan depurar esos restos y validar el reemplazo para todas las operaciones, incluidas la activación de cuentas y notificaciones.

Se retiró también del cliente la sincronización automática de proyecciones, tanto en mantenimiento como en modo normal, y su cartel y reintento. Las operaciones ya no llaman a ese sincronizador tras modificar personas, ausencias, cuadrantes o alias. La API con Admin SDK consulta las personas desde la colección principal, no necesita esas proyecciones para el directorio operativo. Los documentos históricos de proyecciones no se han borrado. Compilación, tipos y suite local pasan; sigue pendiente el E2E actualizado de CI y validar el resto de flujos de la sustitución.

Para evitar dar por creada una cuenta sin vínculo válido en el almacén Admin SDK, se añadió escritura transaccional de nuevos vínculos explícitos: conserva los existentes, rechaza conflictos y no modifica la cuenta. El alta se detiene antes de crear datos si el almacén no dispone de esa operación. También se adapta el alta de administrador al uso de la identidad Firebase del cliente. Se añadieron pruebas de emulador para idempotencia, conflicto y conservación de cuenta; CI está pendiente. El alta implica operaciones separadas entre Firebase Auth y Firestore, por lo que los fallos parciales todavía requieren pruebas adicionales; no se ha ejecutado sobre cuentas reales.


### Retirada del canal push y verificación Firebase Admin

Por indicación del propietario se han retirado el envío y registro Web Push/FCM, la interfaz y las dependencias de mensajería. Las antiguas rutas `/api/push/*` responden 410; se deja un worker inerte y el cliente intenta desregistrar el worker anterior y su suscripción en cada navegador. Se conservan las notificaciones internas de Firestore y los avisos locales mientras la aplicación está abierta. No se borran buzones ni tokens históricos de Firestore, no se cambian reglas ni variables de producción. Las pestañas antiguas y navegadores que no vuelvan a abrir la aplicación pueden conservar su antiguo worker hasta que se actualicen; no se puede garantizar limpieza remota de todos los dispositivos.

Con el almacén Admin en producción, el login y el middleware usan ahora la verificación de ID tokens del Admin SDK, y comprueban además el proyecto configurado. La resolución de cuentas históricas y los controles de estado permanecen; el verificador histórico se conserva por ahora para pruebas aisladas del almacén anterior. El adaptador tiene pruebas con mocks y con Firebase Admin SDK y Authentication Emulator usando datos sintéticos. El emulador no demuestra permisos ni configuración real, ni firma criptográfica de producción. No se ha hecho migración de identidades. Zero-IAM no está eliminado del repositorio: quedan el almacén REST heredado, rutas/proyecciones, compatibilidad y pruebas por revisar.

### Directorio de compañeros: adaptación Admin (parcial)

El servidor Admin lee las fichas de `/personas`; cuando falta un alias útil,
consulta únicamente los campos mínimos de las cuentas vinculadas a las fichas
de la misma unidad, por lotes. Usa el alias de una única cuenta activa; si hay
varias cuentas activas vinculadas no decide entre ellas. Si no hay alias, usa el
nombre de la ficha o el de esa cuenta única, enmascarado. No consulta ni muestra
propuestas de alias pendientes. Los datos de origen no se escriben. Si no hay
identidad utilizable, se señala como incidencia real y no se afirma que el
listado sea completo. El selector U.G. distingue máscaras repetidas con un
ordinal y sigue seleccionando mediante el ID original; U.S. ya las distingue.
Un ordinal por sí solo no aporta información adicional para reconocer a un
compañero: si dos máscaras coinciden puede ser necesario revisar sus alias.

Las pruebas usan cuentas/fichas sintéticas: API autenticada con almacén en
memoria, sanitización cliente, renderizado de selectores y consulta Admin por
lotes contra Firestore Emulator. En navegador, con el emulador y Firebase Admin,
se ha comprobado seleccionar un compañero y enviar una solicitud individual en
U.G. y U.S., además de verificar el destinatario y los dos avisos persistidos.
No se ha probado ahí la aceptación ni la resolución de la solicitud. Estas
pruebas no verifican cuentas, permisos ni interfaz de producción y no acreditan
la retirada total de Zero-IAM.

### Aislamiento del contexto legado (fase intermedia)

El inicio de sesión y middleware con Firebase Admin resuelven la cuenta sin
crear el contexto de token del almacén legado. Se conserva un adaptador temporal
solo para las pruebas y el almacén antiguo, aún no eliminado. El E2E de
aplicación usa ahora exclusivamente Admin contra el emulador; la verificación
de tokens sintéticos se inyecta solo en el servidor de pruebas. Las reglas aún
se prueban con las proyecciones antiguas, que no se borran ni se sincronizan.
La supresión del almacén antiguo y de sus pruebas/dependencias sigue pendiente.

### Confirmación del envío de cambios

Se detectó que, fuera de mantenimiento, una solicitud podía anunciarse como
enviada aunque Firestore rechazara la escritura. La solicitud y las dos
notificaciones internas se guardan ahora en un único lote de Firestore; la
interfaz solo confirma después de que el lote se acepte. Si falla la escritura,
se informa de que no se pudo confirmar y se pide comprobar el estado antes de
reintentar: una pérdida de conexión puede dejar el resultado incierto. Las
respuestas del compañero, aceptación de contraoferta, cancelación y rechazo
administrativo usan ahora una transacción que vuelve a leer el estado y escribe
los avisos junto con la solicitud. Las reglas propuestas permiten conservar el
tipo de devolución y evitan que el solicitante acepte sin contraoferta. Se
exige firma explícita para aceptación y propuesta, y la caché se actualiza solo
tras confirmar. La auditoría sigue siendo independiente y puede fallar después
de una operación confirmada. Hay pruebas sintéticas de fallo y carreras, no de
producción; las reglas modificadas se deben revisar y publicar coordinadamente
antes del cliente, pues con las antiguas una contraoferta puede rechazarse.
La aprobación administrativa sigue siendo **no atómica**: documento firmado,
cuadrante y estado de solicitud se escriben por separado y algunos errores se
ignoran. No se debe considerar el circuito completo seguro ni confiar en una
aprobación sin verificación independiente; no se ha corregido todavía.

El servidor y middleware ya no importan directamente el contexto ni invocan el
verificador criptográfico del almacén antiguo: la compatibilidad de pruebas está
encapsulada en el propio almacén legado. Con Firebase Admin, el arranque falla
cerrado si falta el verificador Admin o la resolución de cuenta, sin recurrir al
verificador antiguo. La implementación antigua aún existe y por eso la retirada
no está terminada.

### Contraofertas: servicio propio y comprobación de asignación

El selector de respuesta buscaba por error servicios del solicitante. Ahora
presenta únicamente puestos **realmente asignados al compañero que propone**,
con cuadrante, servicio y puesto diferenciados, tanto en U.G. como en U.S.
La propuesta y su aceptación leen ese servicio dentro de la misma transacción
que modifica la solicitud: si ha cambiado el titular real o falta el documento,
la operación se rechaza sin avisos parciales. Esto no sustituye la validación de
viabilidad completa ni impide cambios posteriores. Una contraoferta antigua
sin cuadrante, servicio y puesto identificados ya no se puede aceptar con este
cliente; debe cancelarse y formularse de nuevo sin borrar el histórico.

Se añade la ubicación del servicio a las reglas normales y de mantenimiento:
requieren revisión y publicación coordinada antes del cliente. Las reglas no
obligan a todos los clientes o escritores privilegiados a usar esta transacción.
En aprobación administrativa se ha añadido un control para que no se apruebe
un estado anterior al acuerdo, pero todavía puede basarse en una caché antigua;
no evita carreras ni convierte la aprobación en atómica. Sigue vigente la
advertencia de comprobar documento, cuadrante y solicitud por separado.

Como protección parcial adicional, antes de generar el documento se comprueba
que los puestos solicitados coincidan con las asignaciones **reales** y que la
fecha no sea ambigua; la aplicación material también hace esa comprobación y
ya no identifica como titular actual a quien solo figura como titular original.
Si falta el puesto de devolución o hay varios candidatos se detiene y se pide
revisión. Esta comprobación utiliza los servicios cargados, que pueden quedar
obsoletos: no elimina la carrera con otras ediciones ni corrige los éxitos
falsos del resto de la aprobación.
La preparación de una aprobación opera ahora sobre una copia de la solicitud,
de modo que una validación rechazada no deja por adelantado datos de resolución
en la caché compartida. Esto tampoco corrige la confirmación anticipada al final
del flujo heredado: la aprobación continúa pendiente de rediseño transaccional.


### Preparación de la aprobación transaccional

El motor de viabilidad se ha separado del servicio de cliente para poder reutilizarlo
en servidor, conservando las exportaciones existentes. Esta extracción no cambia el
flujo de aprobación ni lo hace atómico. Sigue pendiente diseñar y probar una única
transacción que revalide los datos actuales y sus conflictos, y que confirme juntos
solicitud, servicios, documento y avisos; debe fallar cerrada cuando no pueda garantizarse.
Hasta entonces no considerar segura la autorización sin verificación independiente.


### Pausa preventiva de autorizaciones (rama, sin desplegar)

La autorización heredada se ha retirado del servicio cliente y sustituido por
un rechazo explícito sin escrituras. El rechazo administrativo permanece disponible.
Las reglas preparadas bloquean al cliente, incluso ADMIN, al crear o transicionar
una solicitud a APROBADA_ADMIN; los históricos ya aprobados se conservan. También
bloquean crear justificantes de solicitudes fuera de la futura transacción, y el
endpoint de sellado rechaza solicitudes de cambio. Se conserva el sellado de las
diligencias independientes de modificación U.S. La prueba local comprueba que
intentos concurrentes U.G./U.S. no mutan caché, solicitud ni servicio.

**No es la transacción solicitada**: no se pueden aprobar cambios con este cliente.
Las reglas todavía no están publicadas y no limitan Admin SDK u otros escritores
privilegiados. Un cliente antiguo con permisos para editar servicios puede seguir
modificando cuadrantes por separado; no se garantiza exclusividad al desplegar.
La pausa requiere revisar los clientes activos, reglas y secuencia de despliegue
conjuntamente. Faltan transacción de servidor, revalidación de servicios y ausencias
y sus escritores concurrentes, métricas, rollback, idempotencia y pruebas oficiales.
Las pruebas antiguas de aprobación satisfactoria no reflejan la pausa y fallan;
no se ha marcado como completado ni se han suprimido sus expectativas.


### Motor de aprobación en preparación

Se ha implementado un primer motor servidor que lee solicitud, cuenta, fichas,
cuadrantes, servicios e incidencias dentro de una transacción de Firebase Admin,
y prepara conjuntamente documento sellado, servicios, métricas, estado, avisos
y auditoría. El motor falla ante lecturas incompletas, puestos obsoletos, ausencia,
falta de firma o conflicto de escritura. Hay pruebas sintéticas para U.G., U.S.,
mismo día, ausencia, rollback y solicitudes concurrentes; se ha añadido una prueba
específica para el emulador Firestore oficial.

**No está activado**: la API y la interfaz mantienen la pausa. Las pruebas sintéticas
no demuestran el comportamiento real de los bloqueos ni la interacción con todos
los escritores de ausencias o cuadrantes, incluidos los privilegiados. También está
pendiente conectar el cliente a la API, invalidar cachés solo tras confirmación,
adaptar y ejecutar la suite integral y probar ambos sentidos de carreras con otros
escritores. No autorizar su uso ni considerarlo terminado hasta completar eso.


La prueba del emulador oficial de Firestore pasó para U.G., U.S., el conflicto
de documento preexistente y dos intentos simultáneos sobre la misma solicitud.
En la prueba de carrera, una alta de ausencia esperó mientras la transacción
estaba bloqueada y se ejecutó después de confirmarse la aprobación; por ello
**no prueba que el otro escritor valide la ausencia frente al cambio recién
aprobado**. Hay que corregir y probar también ese segundo escritor antes de
levantar la pausa. El prototipo de llamada cliente e invalidación de caché no
se ha integrado: requiere una solución y pruebas para recargas, funcionamiento
sin conexión, lecturas en vuelo y varias pestañas, además del resultado incierto
de una respuesta interrumpida. La API, el cliente y los botones siguen
deliberadamente bloqueados, sin activar el motor transaccional.

#### Revisión pendiente de escritores y pruebas

El inventario inicial identifica rutas que no comparten todavía un protocolo
transaccional con la aprobación; no es una auditoría completa:

- U.S.: `solicitarAusenciaUS`, `resolverSolicitudAusenciaUS` y
  `modificarSolicitudAusenciaUS` en `src/services/ausenciasUSService.ts`
  escriben documentos de ausencia; las reglas permiten actualización por ADMIN.
- U.G.: `comunicarAusencia` y `resolverIncidenciaAdmin` en
  `src/services/ausenciasService.ts` escriben incidencias.
- Servicios y cuadrantes: `src/services/cuadranteService.ts` contiene varias
  rutas de edición, publicación y ajuste; también hay operaciones privilegiadas
  en `server/firebaseAdminStore.ts`, que no están sujetas a reglas de cliente.

Antes de habilitar hay que definir qué operaciones posteriores a una permuta
aprobada pueden modificarse y cómo se validan, integrar todos los escritores
pertinentes (incluidos los privilegiados) y ensayar carreras en ambos órdenes.
No basta con que la transacción de aprobación detecte cambios anteriores.

La prueba sintética incluye ahora permutas entre dos cuadrantes para ambas
unidades y comprueba que las métricas persistidas usen alias. Se añadieron casos
análogos al test del emulador oficial, pero **los casos nuevos no se han ejecutado
contra el emulador** en este entorno, donde no hay Java ni Firebase CLI. La suite
integral histórica continúa fallando: sus escenarios de autorización esperan
un resultado exitoso incompatible con la pausa. No se han alterado esas
expectativas para aparentar una verificación completa.

En la revisión del acuerdo se detectó que las reglas anteriores de
`canCuentaUpdateSolicitud` permitían al destinatario, desde
`PENDIENTE_COMPAÑERO`, cambiar la devolución y pasar directamente a
`PENDIENTE_ADMIN`; ADMIN podía modificar solicitudes indiscriminadamente.
Las reglas de esta rama se han reforzado: la respuesta directa no puede cambiar
los términos, una modificación de devolución exige contraoferta, y el rechazo
administrativo no altera el acuerdo. La creación exige la identidad propia y
prohíbe introducir firmas ajenas, incluso para cuentas ADMIN. Esto restringe a
ADMIN sin persona vinculada la creación directa de solicitudes; debe verificarse
el impacto funcional antes de publicar. Se han añadido pruebas adversariales al
emulador y al job dedicado, **todavía no ejecutadas en esta versión**. Las reglas
preparadas no se han desplegado y Admin SDK las evade.

Estas barreras no prueban los acuerdos existentes, que pudieron crearse con las
reglas anteriores, ni vinculan criptográficamente las firmas con los términos.
La comprobación del planificador sobre el orden de firmas de una contraoferta
identificada solo detecta un caso inconsistente: **no sustituye un acuerdo
verificable**. Antes de activar la aprobación hay que vincular las aceptaciones
a la versión exacta del acuerdo, auditar los escritores privilegiados y probar
reglas, API y carreras, sin invalidar silenciosamente solicitudes históricas.

El planificador también rechaza modalidades y tipos desconocidos y devoluciones
con identificador o puesto pero sin fecha, sin modificar documentos. Se conserva
la compatibilidad con el tipo de devolución por defecto presente en algunos
cambios individuales. Estos nuevos casos pasaron en pruebas sintéticas locales;
la aprobación continúa bloqueada.

Las pruebas de transacción U.G./U.S., incluidos los nuevos casos de dos
cuadrantes, también pasaron con el emulador alternativo local Hidane 0.7.0.
No es el emulador oficial ni implementa las reglas de seguridad, por lo que
no sustituye la ejecución pendiente con Firebase. En su carrera de ausencia
la inserción también terminó después de la aprobación: sigue pendiente validar
el escritor posterior.

La ejecución CI `47501832823` sobre `849b1ca` terminó el job dedicado con
éxito: emulador oficial, aprobación U.G./U.S. (incluidos dos cuadrantes),
transiciones con las nuevas reglas y suite principal de reglas. No acredita
la carrera posterior de ausencias: la inserción quedó después del commit.
El job principal falló en la suite histórica que espera aprobar, y el E2E de
mantenimiento falló al intentar crear su semilla con el token de ADMIN, que
ahora correctamente no puede crear solicitudes en nombre de otros. La semilla
de ese test se ha trasladado al Admin SDK del emulador y se mantiene la lectura
con token real; debe repetirse el CI para confirmar el arreglo. También se
corrigió el arranque ESM del servidor y pasó la prueba específica de Vercel.

Repetición `47502195198` sobre `ffd9f04`: el job de aprobación y reglas con
emulador oficial y el E2E sintético completo pasaron. El job principal continúa
fallando en `npm test`: hay expectativas históricas de autorización exitosa que
no corresponden a la pausa. En la ejecución local independiente de todos los
bloques también aparecen pruebas antiguas que exigen que `firestore.rules` no
cambie, además de expectativas de aprobación; no se han alterado para simular
éxito. El arranque ESM corregido pasó su prueba específica 3/3.

No debe habilitarse la aprobación ni considerarse lista la rama para producción:
la prueba de inserción posterior no valida los escritores de ausencias y sigue
sin acreditarse el acuerdo histórico sobre términos exactos. El resultado del
E2E existente no cubre la aprobación completa porque esta sigue pausada.

El propietario indicó que una ausencia comunicada después de una permuta debe
registrarse, avisar a Administración y gestionar la cobertura; no debe
bloquearse ni ocultarse. Se preparó un planificador conservador U.G./U.S. y un
**prototipo interno no conectado** de alta U.S.: reevalúa los servicios
confirmados en la transacción que registra la ausencia y crea un aviso de
revisión si hay asignaciones afectadas o datos incompletos. No cambia puestos,
no implementa la cobertura completa y todavía no sustituye las rutas reales de
ausencias. Incluye casos antes, después y simultáneos frente a la aprobación en
el emulador alternativo local; queda pendiente el CI con emulador oficial y,
sobre todo, integrar y verificar todos los escritores reales, U.G. y U.S.,
incluidos los privilegiados. La aprobación sigue pausada.

CI `47504466609` (commit `cf6be86`): el emulador oficial pasó los casos del
prototipo U.S. antes, después y en paralelo con la aprobación, además de las
reglas y transiciones; el E2E existente también pasó. El job principal sigue
fallando por `npm test`. Esto verifica el prototipo, no los escritores reales;
no justifica habilitarlo ni levantar la pausa de aprobación.

### Reconfirmación de acuerdos y límite de cobertura

Se añadió en la rama un recorrido de consulta y confirmación explícita autenticada de los términos actuales, con autorización por cuenta/persona, huella canónica y constancias de servidor en una transacción. Los cambios en los términos invalidan la constancia para esa versión; los reintentos son idempotentes y las constancias antiguas se conservan en un historial separado. Los sellos HMAC dependen de `CSV_HMAC_SECRET`: su rotación invalida las constancias existentes y requeriría volver a confirmar. No se considera probado el consentimiento histórico a partir de las antiguas firmas textuales, ni se han consultado datos reales. La reconfirmación no equivale a una firma electrónica cualificada ni aprueba la solicitud. Las solicitudes caducadas o sin plazo verificable no pueden reconfirmarse en este flujo.

Se añadieron ensayos sintéticos de identidad, falta de confirmaciones, modificación de términos, conservación del historial, rollback, rutas de aceptación y denegación de acceso directo a subcolecciones por reglas. Pasaron las pruebas unitarias, lint, build, verificación estática de reglas y la prueba de transacción con Hidane (no implementa reglas oficiales). CI oficial `47505762975` sobre `fc8283a`: pasaron el job de transacción/reglas y el E2E sintético, incluida la reconfirmación. El job principal falló en `npm test`: la ejecución local reproduce el primer fallo en `permutasUSAdmin.test.ts` (22/29), que aún espera que la aprobación pausada esté habilitada. No es un CI completo verde.

La aprobación administrativa **sigue bloqueada**. El prototipo de registro de ausencia U.S. continúa sin conexión a los escritores reales ni validaciones completas; la gestión de cobertura U.G. y todos los escritores concurrentes aún deben integrarse. No hay garantía de aviso ni gestión de cobertura real para una ausencia sobrevenida. Hasta probar esos flujos y todas sus carreras no se puede habilitar la aprobación ni anunciar que está terminada. No se han desplegado reglas ni datos ni se ha fusionado esta rama.
