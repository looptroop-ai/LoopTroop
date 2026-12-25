import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { validateJson } from '../../middleware/validation'
import { filesRouter } from '../files'
import { profileRouter } from '../profiles'
import { projectRouter } from '../projects'
import { ticketRouter } from '../tickets'

/**
 * `validateJson` rejects malformed JSON but lets an empty body through, because
 * several routes take none. A route that needs one has to answer 400 itself.
 */
describe('JSON routes sent an empty body', () => {
  const app = new Hono()
  app.use('/api/*', validateJson)
  for (const router of [filesRouter, profileRouter, projectRouter, ticketRouter]) app.route('/api', router)

  it.each([
    ['POST', '/api/projects'],
    ['PATCH', '/api/projects/1'],
    ['POST', '/api/profile'],
    ['PATCH', '/api/profile'],
    ['POST', '/api/tickets'],
    ['PATCH', '/api/tickets/1:X-1'],
    ['POST', '/api/files/open-path'],
  ])('answers 400 to %s %s', async (method, path) => {
    const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json' } })
    expect(res.status).toBe(400)
    expect(await res.json()).toHaveProperty('error')
  })
})
