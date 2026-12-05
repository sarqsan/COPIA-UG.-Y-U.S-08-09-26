/** Ejecuta en orden las cargas de una misma clave, incluso si una carga falla.
 * Las claves diferentes no se bloquean entre sí. La carga nueva nunca comparte
 * el resultado de una anterior, que podría haberse iniciado antes de un cambio.
 */
export class SerializadorPorClave {
  private colas = new Map<string, Promise<void>>();

  async ejecutar<T>(clave: string, operacion: () => Promise<T>): Promise<T> {
    const anterior = this.colas.get(clave);
    let liberar!: () => void;
    const turno = new Promise<void>(resolve => { liberar = resolve; });
    this.colas.set(clave, turno);
    try {
      if (anterior) await anterior;
      return await operacion();
    } finally {
      if (this.colas.get(clave) === turno) this.colas.delete(clave);
      liberar();
    }
  }
}
