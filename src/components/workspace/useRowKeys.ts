import { useState } from 'react'

/**
 * React keys for rows that have no stable id of their own. A key belongs to its row: reorder or
 * filter `keys` together with the rows and pass them to `setKeys`. Rows appended to the list get
 * unused keys by themselves.
 */
export function useRowKeys(length: number): [keys: number[], setKeys: (keys: number[]) => void] {
  const [stored, setKeys] = useState<number[]>([])
  const keys = stored.slice(0, length)
  for (let next = Math.max(-1, ...keys) + 1; keys.length < length; next += 1) keys.push(next)
  return [keys, setKeys]
}
