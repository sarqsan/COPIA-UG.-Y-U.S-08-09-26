import assert from 'node:assert/strict';

type Data = Record<string, any>;
class Ref {
  constructor(public path: string) {}
  doc(id: string) { return new Ref(`${this.path}/${id}`); }
  collection(id: string) { return new Ref(`${this.path}/${id}`); }
  limit(n: number) { return new Q(this.path, n); }
  where(key: string, op: string, value: any) { return new Q(this.path, 2001, [key, op, value]); }
  get id() { return this.path.split('/').at(-1)!; }
}
class Q {
  constructor(public path: string, public n: number, public filter?: [string, string, any]) {}
  limit(n: number) { this.n = n; return this; }
}
export class MockDb {
  docs = new Map<string, Data>();
  tail = Promise.resolve();
  failCommit = false;
  collection(p: string) { return new Ref(p); }
  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const prev = this.tail; let release!: () => void;
    this.tail = new Promise<void>(r => { release = r; });
    await prev;
    try {
      const staged: Array<[string, string, any]> = [];
      let wrote = false;
      const tx = {
        get: async (r: Ref | Q) => {
          assert.equal(wrote, false, 'Firestore exige leer antes de escribir');
          if (r instanceof Q) {
            const docs = [...this.docs.entries()].filter(([path, data]) => path.startsWith(r.path + '/') && path.slice(r.path.length + 1).indexOf('/') === -1 && (!r.filter || (r.filter[1] === 'in' && r.filter[2].includes(data[r.filter[0]])))).slice(0, r.n).map(([path, data]) => ({ id: path.split('/').at(-1), ref: new Ref(path), data: () => structuredClone(data) }));
            return { docs, size: docs.length };
          }
          const data = this.docs.get(r.path);
          return { id: r.id, exists: !!data, data: () => data && structuredClone(data) };
        },
        create: (r: Ref, value: any) => { wrote = true; staged.push(['create', r.path, value]); },
        update: (r: Ref, value: any) => { wrote = true; staged.push(['update', r.path, value]); },
      };
      const result = await fn(tx);
      const next = structuredClone(this.docs);
      for (const [op, path, value] of staged) {
        if (op === 'create' && next.has(path)) throw new Error('already exists');
        if (op === 'update' && !next.has(path)) throw new Error('not found');
        next.set(path, op === 'update' ? { ...next.get(path), ...structuredClone(value) } : structuredClone(value));
      }
      if (this.failCommit) throw new Error('fallo simulado al confirmar');
      this.docs = next;
      return result;
    } finally { release(); }
  }
}
