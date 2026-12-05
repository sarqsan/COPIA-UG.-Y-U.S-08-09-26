/**
 * Prototipo aislado: limita TODAS las concesiones del ruleset de mantenimiento
 * al UID Firebase indicado, conservando además cada condición existente.
 * No publica ni escribe archivos. No es suficiente para controlar la API con
 * privilegios de servidor, ni demuestra por sí solo el acceso en producción.
 */
export function buildOwnerMaintenanceRules(source, firebaseUid) {
  if (typeof source !== 'string' || !source.includes("rules_version = '2';")) {
    throw new Error('Ruleset de mantenimiento inválido.');
  }
  // Limitar el alfabeto impide inyectar expresiones de reglas. Si el UID real
  // usa otros caracteres, hay que revisar su representación; no hacer fallback.
  if (typeof firebaseUid !== 'string' || !/^[A-Za-z0-9_:-]{1,128}$/.test(firebaseUid)) {
    throw new Error('UID Firebase ausente o no admitido por el prototipo.');
  }
  // El prototipo admite únicamente el formato generado que se audita aquí;
  // no intentar adivinar la sintaxis de archivos arbitrarios.
  if (source.includes('/*')) throw new Error('Comentarios de bloque no admitidos.');
  const lines = source.split('\n');
  const output = [];
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^\s*allow\b/.test(line)) {
      if (/\ballow\s+[A-Za-z,\s]+:/.test(line.replace(/\/\/.*$/, ''))) {
        throw new Error('Cláusula allow fuera del formato esperado.');
      }
      output.push(line);
      continue;
    }
    let statement = line;
    while (!statement.includes(';') && i + 1 < lines.length) statement += '\n' + lines[++i];
    const match = statement.match(/^(\s*)allow\s+([A-Za-z,\s]+):\s*if\s+([\s\S]+?);([^;]*)$/);
    if (!match || !match[3].trim() || match[3].includes(';') || !/^\s*(?:\/\/[^\n]*)?$/.test(match[4])) {
      throw new Error('No se puede transformar una cláusula allow de forma segura.');
    }
    const [, indent, operations, condition, trailing] = match;
    output.push(`${indent}allow ${operations.trim()}: if request.auth != null && request.auth.uid == '${firebaseUid}' && (${condition.trim()});${trailing}`);
    count++;
  }
  if (count === 0) throw new Error('Ruleset sin cláusulas allow.');
  return { rules: output.join('\n'), count };
}
