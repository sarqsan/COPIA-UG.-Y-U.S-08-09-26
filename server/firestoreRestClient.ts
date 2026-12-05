import { getConfiguredFirebaseProjectId } from './firebaseIdTokenVerifier.js';
import { resolveFirebaseWebClientConfig } from './firebaseWebClientConfig.js';

/**
 * Cliente HTTP REST de Cloud Firestore v1 para arquitectura Zero-IAM.
 *
 * - NO utiliza Firebase Admin SDK ni credenciales de cuenta de servicio.
 * - TODA petición adjunta `Authorization: Bearer <firebaseIdToken>` del usuario autenticado,
 *   de modo que Firestore evalúa íntegramente `firestore.rules` para cada operación.
 * - Soporta tanto Firestore de producción (`https://firestore.googleapis.com/v1`)
 *   como el Emulador oficial (`FIRESTORE_EMULATOR_HOST`).
 */

export class FirestoreRestError extends Error {
  readonly status: number;
  readonly firestoreCode: string;

  constructor(status: number, firestoreCode: string, message: string) {
    super(message);
    this.name = 'FirestoreRestError';
    this.status = status;
    this.firestoreCode = firestoreCode;
  }
}

export interface FirestoreRestConfig {
  projectId: string;
  databaseId: string;
  emulatorHost?: string;
  fetchImpl?: typeof fetch;
}

export function readConfiguredFirestoreDatabaseId(): string {
  const envDbId =
    process.env.FIRESTORE_DATABASE_ID?.trim() ||
    process.env.VITE_FIRESTORE_DATABASE_ID?.trim();
  if (envDbId) return envDbId;
  return resolveFirebaseWebClientConfig().firestoreDatabaseId || '(default)';
}

export function buildFirestoreRestBase(config?: Partial<FirestoreRestConfig>): {
  origin: string;
  projectId: string;
  databaseId: string;
  databasePath: string;
  documentsRoot: string;
  fetchImpl: typeof fetch;
} {
  const projectId = (config?.projectId || getConfiguredFirebaseProjectId()).trim();
  const databaseId = (config?.databaseId || readConfiguredFirestoreDatabaseId()).trim() || '(default)';
  const emulatorHost = (config?.emulatorHost ?? process.env.FIRESTORE_EMULATOR_HOST ?? '').trim();
  const origin = emulatorHost
    ? (emulatorHost.startsWith('http://') || emulatorHost.startsWith('https://')
        ? emulatorHost.replace(/\/+$/, '')
        : `http://${emulatorHost.replace(/\/+$/, '')}`)
    : 'https://firestore.googleapis.com';
  const databasePath = `projects/${projectId}/databases/${databaseId}`;
  const documentsRoot = `${databasePath}/documents`;
  return {
    origin,
    projectId,
    databaseId,
    databasePath,
    documentsRoot,
    fetchImpl: config?.fetchImpl || fetch,
  };
}

// ---------------------------------------------------------------------------
// Codificación / decodificación Firestore REST Value <-> JS
// ---------------------------------------------------------------------------

export function encodeFirestoreValue(value: unknown): Record<string, any> {
  if (value === null || value === undefined) {
    return { nullValue: null };
  }
  if (typeof value === 'boolean') {
    return { booleanValue: value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { nullValue: null };
    }
    if (Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (value instanceof Date) {
    return { timestampValue: value.toISOString() };
  }
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value
          .filter((item) => item !== undefined)
          .map((item) => encodeFirestoreValue(item)),
      },
    };
  }
  if (typeof value === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      fields[k] = encodeFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

export function encodeFirestoreFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined) continue;
    fields[k] = encodeFirestoreValue(v);
  }
  return fields;
}

export function decodeFirestoreValue(val: Record<string, any> | undefined): any {
  if (!val || typeof val !== 'object') return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('bytesValue' in val) return String(val.bytesValue);
  if ('referenceValue' in val) return String(val.referenceValue);
  if ('geoPointValue' in val) return val.geoPointValue;
  if ('arrayValue' in val) {
    const arr = Array.isArray(val.arrayValue?.values) ? val.arrayValue.values : [];
    return arr.map((item: any) => decodeFirestoreValue(item));
  }
  if ('mapValue' in val) {
    return decodeFirestoreFields(val.mapValue?.fields || {});
  }
  return undefined;
}

export function decodeFirestoreFields(fields: Record<string, any> | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const [k, v] of Object.entries(fields)) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

export function extractDocIdFromName(docName: string): string {
  const idx = docName.lastIndexOf('/');
  return idx >= 0 ? docName.slice(idx + 1) : docName;
}

function encodeDocPathSegments(relPath: string): string {
  return relPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export interface FirestoreStructuredQueryFilter {
  field: string;
  op:
    | 'EQUAL'
    | 'NOT_EQUAL'
    | 'LESS_THAN'
    | 'LESS_THAN_OR_EQUAL'
    | 'GREATER_THAN'
    | 'GREATER_THAN_OR_EQUAL'
    | 'IN'
    | 'ARRAY_CONTAINS';
  value: unknown;
}

export interface FirestoreRestWriteOp {
  type: 'set' | 'merge' | 'create' | 'delete' | 'verify';
  precondition?: { exists?: boolean; updateTime?: string };
  docPath: string;
  data?: Record<string, any>;
}

export class FirestoreRestClient {
  private readonly cfg: ReturnType<typeof buildFirestoreRestBase>;

  constructor(config?: Partial<FirestoreRestConfig>) {
    this.cfg = buildFirestoreRestBase(config);
  }

  get projectId(): string {
    return this.cfg.projectId;
  }

  get databaseId(): string {
    return this.cfg.databaseId;
  }

  get documentsRoot(): string {
    return this.cfg.documentsRoot;
  }

  private fullDocName(relDocPath: string): string {
    const clean = relDocPath.replace(/^\/+|\/+$/g, '');
    return `${this.cfg.documentsRoot}/${clean}`;
  }

  private async request(
    method: string,
    urlPath: string,
    idToken: string,
    body?: any
  ): Promise<{ status: number; json: any }> {
    if (!idToken || !idToken.trim()) {
      throw new FirestoreRestError(
        401,
        'UNAUTHENTICATED',
        'Se requiere un Firebase ID Token verificado para operar sobre Firestore REST.'
      );
    }

    const url = `${this.cfg.origin}${urlPath}`;
    const resp = await this.cfg.fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${idToken.trim()}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const text = await resp.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    if (!resp.ok) {
      const errObj = Array.isArray(json) ? json[0]?.error : json?.error;
      const firestoreCode = String(errObj?.status || `HTTP_${resp.status}`);
      const message = String(errObj?.message || `Error Firestore REST (${resp.status})`);
      throw new FirestoreRestError(resp.status, firestoreCode, message);
    }

    return { status: resp.status, json };
  }

  async getDocument(
    relDocPath: string,
    idToken: string,
    transaction?: string
  ): Promise<{ id: string; data: Record<string, any>; exists: boolean; updateTime?: string }> {
    const encoded = encodeDocPathSegments(relDocPath);
    const txQuery = transaction ? `?transaction=${encodeURIComponent(transaction)}` : '';
    try {
      const { json } = await this.request(
        'GET',
        `/v1/${this.cfg.documentsRoot}/${encoded}${txQuery}`,
        idToken
      );
      return {
        id: extractDocIdFromName(String(json?.name || relDocPath)),
        data: decodeFirestoreFields(json?.fields),
        exists: true,
        updateTime: typeof json?.updateTime === 'string' ? json.updateTime : undefined,
      };
    } catch (err: any) {
      if (err instanceof FirestoreRestError && err.status === 404) {
        return {
          id: extractDocIdFromName(relDocPath),
          data: {},
          exists: false,
        };
      }
      throw err;
    }
  }

  async listCollection(
    relCollectionPath: string,
    idToken: string,
    pageSize: number = 300
  ): Promise<Array<{ id: string; data: Record<string, any> }>> {
    const encoded = encodeDocPathSegments(relCollectionPath);
    const results: Array<{ id: string; data: Record<string, any> }> = [];
    let pageToken = '';

    do {
      const qs = new URLSearchParams({ pageSize: String(pageSize) });
      if (pageToken) qs.set('pageToken', pageToken);
      const { json } = await this.request(
        'GET',
        `/v1/${this.cfg.documentsRoot}/${encoded}?${qs.toString()}`,
        idToken
      );
      const docs = Array.isArray(json?.documents) ? json.documents : [];
      for (const docItem of docs) {
        results.push({
          id: extractDocIdFromName(String(docItem.name || '')),
          data: decodeFirestoreFields(docItem.fields),
        });
      }
      pageToken = typeof json?.nextPageToken === 'string' ? json.nextPageToken : '';
    } while (pageToken);

    return results;
  }

  async runQuery(params: {
    collectionId: string;
    parentRelPath?: string;
    filters?: FirestoreStructuredQueryFilter[];
    limit?: number;
    idToken: string;
  }): Promise<Array<{ id: string; data: Record<string, any> }>> {
    const parentUrl = params.parentRelPath
      ? `/v1/${this.cfg.documentsRoot}/${encodeDocPathSegments(params.parentRelPath)}:runQuery`
      : `/v1/${this.cfg.documentsRoot}:runQuery`;

    const structuredQuery: Record<string, any> = {
      from: [{ collectionId: params.collectionId }],
    };

    const filters = params.filters || [];
    if (filters.length === 1) {
      structuredQuery.where = {
        fieldFilter: {
          field: { fieldPath: filters[0].field },
          op: filters[0].op,
          value: encodeFirestoreValue(filters[0].value),
        },
      };
    } else if (filters.length > 1) {
      structuredQuery.where = {
        compositeFilter: {
          op: 'AND',
          filters: filters.map((f) => ({
            fieldFilter: {
              field: { fieldPath: f.field },
              op: f.op,
              value: encodeFirestoreValue(f.value),
            },
          })),
        },
      };
    }

    if (typeof params.limit === 'number' && params.limit > 0) {
      structuredQuery.limit = params.limit;
    }

    const { json } = await this.request('POST', parentUrl, params.idToken, {
      structuredQuery,
    });

    const rows = Array.isArray(json) ? json : [];
    const results: Array<{ id: string; data: Record<string, any> }> = [];
    for (const row of rows) {
      if (row?.document?.name) {
        results.push({
          id: extractDocIdFromName(String(row.document.name)),
          data: decodeFirestoreFields(row.document.fields),
        });
      }
    }
    return results;
  }

  private buildWriteEntry(op: FirestoreRestWriteOp): Record<string, any> {
    const name = this.fullDocName(op.docPath);
    if (op.type === 'delete') {
      return { delete: name };
    }
    if (op.type === 'verify') {
      if (!op.precondition || (op.precondition.exists === undefined && !op.precondition.updateTime)) throw new Error('Precondición de verificación ausente.');
      return { verify: name, currentDocument: op.precondition };
    }
    const cleanData = op.data || {};
    const fields = encodeFirestoreFields(cleanData);
    const writeObj: Record<string, any> = {
      update: {
        name,
        fields,
      },
    };
    if (op.precondition) writeObj.currentDocument = op.precondition;
    if (op.type === 'merge') {
      writeObj.updateMask = {
        fieldPaths: Object.keys(fields),
      };
    } else if (op.type === 'create') {
      writeObj.currentDocument = { exists: false };
    }
    return writeObj;
  }

  async createDocument(
    relDocPath: string,
    data: Record<string, any>,
    idToken: string
  ): Promise<void> {
    await this.commitWrites([{ type: 'create', docPath: relDocPath, data }], idToken);
  }

  async setDocument(
    relDocPath: string,
    data: Record<string, any>,
    idToken: string,
    options?: { merge?: boolean }
  ): Promise<void> {
    const type = options?.merge ? 'merge' : 'set';
    await this.commitWrites([{ type, docPath: relDocPath, data }], idToken);
  }

  async deleteDocument(relDocPath: string, idToken: string): Promise<void> {
    const encoded = encodeDocPathSegments(relDocPath);
    await this.request('DELETE', `/v1/${this.cfg.documentsRoot}/${encoded}`, idToken);
  }

  async commitWrites(
    ops: FirestoreRestWriteOp[],
    idToken: string,
    transaction?: string
  ): Promise<void> {
    if (ops.length === 0 && !transaction) return;
    const writes = ops.map((op) => this.buildWriteEntry(op));
    await this.request('POST', `/v1/${this.cfg.documentsRoot}:commit`, idToken, {
      writes,
      ...(transaction ? { transaction } : {}),
    });
  }

  async beginTransaction(idToken: string): Promise<string> {
    const { json } = await this.request(
      'POST',
      `/v1/${this.cfg.documentsRoot}:beginTransaction`,
      idToken,
      { options: { readWrite: {} } }
    );
    const tx = typeof json?.transaction === 'string' ? json.transaction : '';
    if (!tx) {
      throw new FirestoreRestError(500, 'INTERNAL', 'No se pudo iniciar transacción en Firestore REST.');
    }
    return tx;
  }

  async rollbackTransaction(transaction: string, idToken: string): Promise<void> {
    try {
      await this.request('POST', `/v1/${this.cfg.documentsRoot}:rollback`, idToken, {
        transaction,
      });
    } catch {
      // Mejor esfuerzo al revertir transacción abortada
    }
  }
}
