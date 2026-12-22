/**
 * Память клиента — своя маленькая база IndexedDB `zvonok` (Р-10).
 *
 * Своя, а не настроек приложения: номер телефона — один на все приложения
 * адреса, а базы у них разные. IndexedDB, а не localStorage, — её видит и
 * service worker. Снаружи можно передать другую: `Store` — три метода.
 */

export type Store = {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  /** Кладёт, если пусто, и отдаёт то, что лежит, — одним действием: приложений может быть открыто несколько. */
  init<T>(key: string, value: T): Promise<T>
}

const DB = 'zvonok'
const TABLE = 'kv'

export function openStore(): Store {
  let opened: Promise<IDBDatabase> | null = null

  function open(): Promise<IDBDatabase> {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB, 1)
      request.onupgradeneeded = () => request.result.createObjectStore(TABLE)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        // Не держать базу, если её удаляют или браузер закрыл её сам.
        db.onversionchange = () => {
          db.close()
          opened = null
        }
        db.onclose = () => {
          opened = null
        }
        resolve(db)
      }
    }).catch((error: unknown) => {
      opened = null
      throw error
    })
    return opened
  }

  async function run<T>(mode: IDBTransactionMode, work: (table: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      let result: T
      const transaction = db.transaction(TABLE, mode)
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(transaction.error)
      work(transaction.objectStore(TABLE), (value) => {
        result = value
      })
    })
  }

  return {
    get: <T>(key: string) =>
      run<T | undefined>('readonly', (table, done) => {
        const request = table.get(key)
        request.onsuccess = () => done(request.result as T | undefined)
      }),
    set: (key, value) =>
      run<void>('readwrite', (table) => {
        table.put(value, key)
      }),
    init: <T>(key: string, value: T) =>
      run<T>('readwrite', (table, done) => {
        const request = table.get(key)
        request.onsuccess = () => {
          if (request.result === undefined) table.put(value, key)
          done(request.result === undefined ? value : (request.result as T))
        }
      }),
  }
}
