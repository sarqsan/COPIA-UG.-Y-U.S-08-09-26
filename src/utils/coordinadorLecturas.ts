/** Deduplica lecturas y serializa su invalidación con las lecturas en curso. */
export class CoordinadorLecturas {
  private lecturas = new Map<string, Promise<unknown>>();
  private barrera: Promise<void> | null = null;

  async leer<T>(clave: string, cargar: () => Promise<T>): Promise<T> {
    // Una segunda invalidación puede encadenarse mientras esperamos la primera.
    while (this.barrera) await this.barrera;
    const existente = this.lecturas.get(clave);
    if (existente) return existente as Promise<T>;
    const lectura = Promise.resolve().then(cargar);
    this.lecturas.set(clave, lectura);
    try { return await lectura; }
    finally { if (this.lecturas.get(clave) === lectura) this.lecturas.delete(clave); }
  }

  async invalidar(limpiar: () => void): Promise<void> {
    const anterior = this.barrera;
    let liberar!: () => void;
    const propia = new Promise<void>(resolve => { liberar = resolve; });
    this.barrera = propia;
    try {
      if (anterior) await anterior;
      // Cualquier lectura que arrancó antes del commit debe terminar antes de
      // borrar la caché; las nuevas esperan detrás de la barrera.
      await Promise.allSettled([...this.lecturas.values()]);
      limpiar();
    } finally {
      if (this.barrera === propia) this.barrera = null;
      liberar();
    }
  }
}
