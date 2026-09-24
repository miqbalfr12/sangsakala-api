/**
 * SingleFlight (In-Flight Request Deduplication)
 *
 * Mencegah thundering herd / dogpiling effect pada PostgreSQL.
 * Jika ada banyak request masuk bersamaan menanyakan kategori/event yang sama,
 * SingleFlight memastikan kalkulasi dan query ke database HANYA dijalankan 1 KALI.
 * Request lainnya akan 'menumpang' (piggyback) pada Promise yang sama,
 * dan menerima hasilnya secara bersamaan begitu selesai.
 */
export class SingleFlight<T> {
  private inFlight = new Map<string, Promise<T>>();

  async do(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const promise = fn().finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, promise);
    return promise;
  }
}
