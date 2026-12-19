import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { drizzle } from 'drizzle-orm/node-sqlite'
import * as schema from './schema'

/**
 * Builds a Drizzle instance bound to the full schema.
 *
 * Drizzle 1.0 RC dropped `schema` from the config type while still accepting it
 * at runtime, so every construction site needs the same assertion. Doing it once
 * here means the day the published types catch up there is a single line to
 * change instead of one compile error per call site — and no `@ts-expect-error`
 * left behind to go stale silently.
 */
export type DrizzleDatabase = ReturnType<typeof drizzle>

export function createDrizzle(client: DatabaseSync): DrizzleDatabase {
  // @ts-expect-error Drizzle 1.0 RC removes `schema` from the config type but accepts it at runtime
  return drizzle({ client: withStatementCache(client), schema })
}

/** Query shapes are parameterised, so this holds every distinct statement the app issues. */
export const STATEMENT_CACHE_LIMIT = 256

/**
 * Hands Drizzle an already compiled statement for SQL it has run before.
 *
 * Its node:sqlite session calls `prepare` on every query, and compiling cost about
 * three times as much as running a typical query. Reuse is safe because node:sqlite
 * resets a statement after each `get`, `all` and `run` (errors included), and closing
 * the connection finalizes every statement it prepared. The one setting Drizzle
 * changes on a statement is `setReadBigInts`, and only ever to true when it maps the
 * rows, so a reused statement starts from the default again. The same pattern backs
 * the log projection's statements in server/log/projection.ts.
 */
export function withStatementCache(client: DatabaseSync): DatabaseSync {
  const statements = new Map<string, StatementSync>()
  const prepare = (sql: string): StatementSync => {
    let statement = statements.get(sql)
    if (statement) {
      // Re-inserted below, so the Map's insertion order is least recently used first.
      statements.delete(sql)
      statement.setReadBigInts(false)
    } else {
      statement = client.prepare(sql)
      if (statements.size >= STATEMENT_CACHE_LIMIT) statements.delete(statements.keys().next().value!)
    }
    statements.set(sql, statement)
    return statement
  }
  return new Proxy(client, {
    get(target, property) {
      if (property === 'prepare') return prepare
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
