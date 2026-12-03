#!/usr/bin/env node
/**
 * Preparación LOCAL del snapshot Auth mínimo para el diagnóstico de afectados.
 *
 * - NO usa red, Firebase, gcloud ni producción.
 * - La entrada y la salida deben estar FUERA del repositorio.
 * - Acepta registros declarados por UID exacto. Si se aporta `email`, calcula
 *   SHA-256 del correo normalizado (trim + minúsculas) y su longitud local;
 *   el correo NO se copia al snapshot de salida.
 * - No imprime UID, correos, nombres ni rutas. Sólo un resumen agregado.
 *
 * Uso:
 *   node scripts/prepararSnapshotAuthAfectados.mjs \
 *     --censo-afectados=/ruta/privada/manifiesto.json \
 *     --entrada=/ruta/privada/auth-declarado.json \
 *     --salida=/ruta/privada/auth-snapshot.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseAffectedManifest, parseAuthSnapshot } from './diagnosticoA9UsSoloLectura.mjs';

const UID_PATTERN = /^[A-Za-z0-9._@:-]{1,128}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;

function localPath(filePath, label, mustExist) {
  if (!filePath) throw new Error(`Falta ${label}.`);
  const resolved = path.resolve(filePath);
  const relative = path.relative(process.cwd(), resolved);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    throw new Error(`${label} debe estar fuera del repositorio.`);
  }
  if (mustExist && !fs.existsSync(resolved)) throw new Error(`No encuentro ${label}.`);
  return resolved;
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw new Error('JSON local no válido o ilegible.');
  }
}

function flag01(value, field) {
  if (!Number.isInteger(value) || ![0, 1].includes(value)) {
    throw new Error(`Campo ${field} inválido; se exige 0/1.`);
  }
  return value;
}

function buildSnapshot(raw, manifest) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('La entrada debe ser un objeto con projectId y records.');
  }
  if (String(raw.projectId || '').trim() !== manifest.projectId) {
    throw new Error('El projectId de la entrada no coincide con el manifiesto.');
  }
  if (!Array.isArray(raw.records) || raw.records.length === 0) {
    throw new Error('La entrada debe contener al menos un registro Auth declarado.');
  }
  if (raw.records.length > 18) throw new Error('La entrada supera el máximo de 18 registros.');

  const allowed = new Set();
  for (const caso of manifest.casos) {
    allowed.add(caso.cuentaUid);
    for (const uid of caso.authUids) allowed.add(uid);
  }

  const seen = new Set();
  const records = raw.records.map((record) => {
    const localId = String(record?.localId || '').trim();
    if (!UID_PATTERN.test(localId)) throw new Error('localId inválido en la entrada.');
    if (!allowed.has(localId)) throw new Error('La entrada contiene un UID ajeno a los seis casos.');
    if (seen.has(localId)) throw new Error('La entrada contiene UID duplicados.');
    seen.add(localId);

    let emailSha256 = String(record?.emailSha256 || '').trim().toLowerCase();
    let emailLocalPartLength = record?.emailLocalPartLength;
    if (record?.email !== undefined) {
      const email = String(record.email).trim().toLowerCase();
      if (!EMAIL_PATTERN.test(email) || email.length > 320) {
        throw new Error('Correo declarado inválido en la entrada local.');
      }
      emailSha256 = createHash('sha256').update(email, 'utf8').digest('hex');
      emailLocalPartLength = email.split('@')[0].length;
    } else if (!/^[a-f0-9]{64}$/.test(emailSha256)) {
      throw new Error('Falta email o emailSha256 válido en la entrada.');
    }
    if (!Number.isInteger(emailLocalPartLength)
      || emailLocalPartLength < 0
      || emailLocalPartLength > 320) {
      throw new Error('emailLocalPartLength inválido.');
    }
    if (typeof record?.disabled !== 'boolean') throw new Error('disabled inválido.');
    return {
      localId,
      emailSha256,
      emailLocalPartLength,
      disabled: record.disabled,
      passwordConfigured: flag01(record?.passwordConfigured, 'passwordConfigured'),
      googleLinked: flag01(record?.googleLinked, 'googleLinked'),
      phoneLinked: flag01(record?.phoneLinked, 'phoneLinked'),
      otherProvider: flag01(record?.otherProvider, 'otherProvider'),
    };
  });

  const artifact = { projectId: manifest.projectId, records };
  // Validación final con el mismo parser que usará el diagnóstico.
  parseAuthSnapshot(artifact, manifest);
  return artifact;
}

function main() {
  const args = process.argv;
  const manifestPath = (args.find((arg) => arg.startsWith('--censo-afectados=')) || '')
    .slice('--censo-afectados='.length);
  const inputPath = (args.find((arg) => arg.startsWith('--entrada=')) || '')
    .slice('--entrada='.length);
  const outputPath = (args.find((arg) => arg.startsWith('--salida=')) || '')
    .slice('--salida='.length);

  const manifestFile = localPath(manifestPath, 'el manifiesto', true);
  const inputFile = localPath(inputPath, 'la entrada Auth declarada', true);
  const outputFile = localPath(outputPath, 'la salida del snapshot', false);
  if (fs.existsSync(outputFile)) {
    throw new Error('La salida ya existe. Se rechaza sobrescribir para evitar mezclar snapshots.');
  }

  const manifest = parseAffectedManifest(readJson(manifestFile));
  const artifact = buildSnapshot(readJson(inputFile), manifest);
  fs.writeFileSync(outputFile, `${JSON.stringify(artifact, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  console.log('SNAPSHOT LOCAL CREADO');
  console.log(`registros: ${artifact.records.length}`);
  console.log('contenido: UID, hash SHA-256, longitud y flags declarados');
  console.log('red: no; produccion: no; correosEnSnapshot: no; salidaIdentificativa: no');
}

try {
  main();
} catch (error) {
  console.error(`PREPARACIÓN DETENIDA: ${String(error?.message || error).slice(0, 300)}`);
  process.exit(1);
}
