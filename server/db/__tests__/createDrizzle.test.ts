import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { eq, sql } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeTempDir, removeTempDir } from '../../test/tempDir'
import { createDrizzle, STATEMENT_CACHE_LIMIT, withStatementCache } from '../createDrizzle'

const rows = sqliteTable('cache_rows', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  label: text('label').notNull(),
  count: integer('count').notNull().default(0),
})

let tempDir: string
let client: DatabaseSync

beforeEach(() => {
  tempDir = makeTempDir('looptroop-statement-cache-')
  client = new DatabaseSync(join(tempDir, 'cache.sqlite'))
  client.exec('CREATE TABLE cache_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0)')
})

afterEach(() => {
  if (client.isOpen) client.close()
  removeTempDir(tempDir)
})

describe('withStatementCache', () => {
  it('reuses the compiled statement for the same SQL and compiles new SQL', () => {
    const cached = withStatementCache(client)
    const first = cached.prepare('SELECT count(*) AS n FROM cache_rows')
    expect(cached.prepare('SELECT count(*) AS n FROM cache_rows')).toBe(first)
    expect(cached.prepare('SELECT id FROM cache_rows')).not.toBe(first)
  })

  it('hands back a reused statement with BigInt reads switched off again', () => {
    const cached = withStatementCache(client)
    cached.prepare('SELECT 7 AS n').setReadBigInts(true)
    expect(cached.prepare('SELECT 7 AS n').get()).toEqual({ n: 7 })
  })

  it('evicts the least recently used statement once the cap is reached', () => {
    const cached = withStatementCache(client)
    const oldest = cached.prepare('SELECT 0 AS n')
    const recent = cached.prepare('SELECT 1 AS n')
    cached.prepare('SELECT 0 AS n')
    for (let index = 2; index <= STATEMENT_CACHE_LIMIT; index += 1) cached.prepare(`SELECT ${index} AS n`)
    // `SELECT 1` was the least recently used when the cap was passed, `SELECT 0` was not.
    expect(cached.prepare('SELECT 0 AS n')).toBe(oldest)
    expect(cached.prepare('SELECT 1 AS n')).not.toBe(recent)
  })

  it('does not cache SQL that fails to compile', () => {
    const cached = withStatementCache(client)
    expect(() => cached.prepare('SELECT missing FROM cache_rows')).toThrow(/no such column/)
    client.exec('ALTER TABLE cache_rows ADD COLUMN missing TEXT')
    expect(cached.prepare('SELECT missing FROM cache_rows').all()).toEqual([])
  })

  it('forwards every other member to the connection, and closing it finalizes cached statements', () => {
    const cached = withStatementCache(client)
    const statement = cached.prepare('SELECT count(*) AS n FROM cache_rows')
    cached.exec("INSERT INTO cache_rows (label) VALUES ('a')")
    expect(cached.isOpen).toBe(true)
    expect(statement.get()).toEqual({ n: 1 })
    cached.close()
    expect(client.isOpen).toBe(false)
    expect(() => statement.get()).toThrow(expect.objectContaining({ code: 'ERR_INVALID_STATE' }))
  })
})

describe('createDrizzle with cached statements', () => {
  it('returns the same rows and plain numbers on repeated and mixed queries', () => {
    const db = createDrizzle(client)
    for (const label of ['a', 'b', 'c']) db.insert(rows).values({ label, count: label.charCodeAt(0) }).run()

    for (let pass = 0; pass < 3; pass += 1) {
      expect(db.select().from(rows).where(eq(rows.label, 'b')).get()).toEqual({ id: 2, label: 'b', count: 98 })
      expect(db.select({ id: rows.id }).from(rows).all()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
      // A raw query is not row-mapped, so it relies on the statement reading plain numbers.
      const total = db.get<{ total: unknown }>(sql`SELECT sum(count) AS total FROM cache_rows`)
      expect(total).toEqual({ total: 294 })
      expect(typeof total?.total).toBe('number')
    }

    db.update(rows).set({ count: 1 }).where(eq(rows.id, 1)).run()
    db.update(rows).set({ count: 2 }).where(eq(rows.id, 2)).run()
    expect(db.select({ count: rows.count }).from(rows).all()).toEqual([{ count: 1 }, { count: 2 }, { count: 99 }])
  })

  it('reuses statements inside transactions, including after a rollback', () => {
    const db = createDrizzle(client)
    expect(() => db.transaction((tx) => {
      tx.insert(rows).values({ label: 'rolled back' }).run()
      throw new Error('abort')
    })).toThrow('abort')
    db.transaction((tx) => { tx.insert(rows).values({ label: 'kept' }).run() })
    expect(db.select({ label: rows.label }).from(rows).all()).toEqual([{ label: 'kept' }])
  })
})
