import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import Fastify from 'fastify'
import { type Quest } from '../src/models'

const sentryMocks = vi.hoisted(() => ({
  finish: vi.fn(),
  setContext: vi.fn(),
  setHttpStatus: vi.fn(),
  setName: vi.fn(),
  setTags: vi.fn(),
  setUser: vi.fn(),
  startInactiveSpan: vi.fn(),
  continueTrace: vi.fn((_headers, callback) => callback()),
  withActiveSpan: vi.fn((_span, callback) => callback()),
  withScope: vi.fn(),
}))

vi.mock('@sentry/node', () => ({
  startInactiveSpan: sentryMocks.startInactiveSpan,
  continueTrace: sentryMocks.continueTrace,
  setHttpStatus: sentryMocks.setHttpStatus,
  withActiveSpan: sentryMocks.withActiveSpan,
  withScope: sentryMocks.withScope,
  captureException: vi.fn(),
}))

const questDistinctMock = vi.hoisted(() => vi.fn())

vi.mock('../src/models', async () => {
  const actual = await vi.importActual('../src/models')
  return {
    ...actual,
    Quest: {
      ...(actual as { Quest: typeof Quest }).Quest,
      distinct: questDistinctMock,
    },
  }
})

import { createApp } from '../src/create-app'
import { registerReportV2Routes } from '../src/controllers/api/report/v2.fastify'
import { mongoV2Actions } from '../src/controllers/api/report/v2.mongo.actions'
import { cloudflareCacheHeaders } from '../src/http/cache-control'
import { toAppRequest } from '../src/http/fastify'
import { ok } from '../src/http/result'

describe('Fastify route adapters', () => {
  beforeEach(() => {
    sentryMocks.startInactiveSpan.mockReturnValue({
      end: sentryMocks.finish,
      updateName: sentryMocks.setName,
    })
    sentryMocks.withScope.mockImplementation((callback) =>
      callback({
        setContext: sentryMocks.setContext,
        setTags: sentryMocks.setTags,
        setUser: sentryMocks.setUser,
      }),
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    questDistinctMock.mockReset()
  })

  test('registers common routes with preserved status and headers', async () => {
    const app = createApp({ disableLogger: true })

    const notFoundResponse = await app.inject('/api/not-found')
    const unsupportedMethodResponse = await app.inject({
      method: 'PUT',
      url: '/api/status',
    })

    const statusBadgeResponse = await app.inject('/api/service-status-badge')

    await app.close()

    expect(notFoundResponse.statusCode).toBe(404)
    expect(unsupportedMethodResponse.statusCode).toBe(404)
    expect(statusBadgeResponse.statusCode).toBe(200)
    expect(statusBadgeResponse.headers['content-type']).toContain('image/svg+xml')
    expect(statusBadgeResponse.body).toContain('service')
  })

  test('allows extension preflights and report submissions only on POST routes', async () => {
    const dropShip = vi.fn(async () => ok())
    const app = createApp({ disableLogger: true, reportV2Actions: { ...mongoV2Actions, dropShip } })
    const url = '/api/report/v2/drop_ship'
    const firefox = 'moz-extension://6b3c3a52-4b1c-4c5e-9a3e-6b6b6b6b0002'
    const chrome = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
    const preflight = (path: string, origin: string, method = 'POST') =>
      app.inject({
        method: 'OPTIONS',
        url: path,
        headers: {
          origin,
          'access-control-request-method': method,
          'access-control-request-headers': 'content-type,x-reporter',
        },
      })

    const response = await preflight(url, firefox)
    expect(response.statusCode).toBe(204)
    expect(response.headers).toMatchObject({
      'access-control-allow-origin': firefox,
      'access-control-allow-methods': 'POST',
      'access-control-allow-headers': 'Content-Type, X-Reporter',
    })
    expect(response.headers['access-control-allow-credentials']).toBeUndefined()
    expect(dropShip).not.toHaveBeenCalled()
    const v3 = await preflight('/api/report/v3/quest', chrome)
    expect(v3.headers['access-control-allow-origin']).toBe(chrome)

    for (const path of ['/api/status', '/api/report/v3/known_quests', '/api/report/v2/missing']) {
      expect((await preflight(path, firefox)).statusCode).toBe(404)
    }
    const wrongMethod = await preflight(url, firefox, 'DELETE')
    expect(wrongMethod.headers['access-control-allow-origin']).toBeUndefined()
    for (const origin of [firefox, chrome, 'https://example.org', firefox + '.example.org']) {
      const allowed = origin === firefox || origin === chrome
      const options = await preflight(url, origin)
      const post = await app.inject({ method: 'POST', url, headers: { origin } })
      expect(post.statusCode).toBe(200)
      for (const result of [options, post]) {
        expect(result.headers['access-control-allow-origin']).toBe(allowed ? origin : undefined)
      }
    }
    await app.close()
  })

  test('routes reports through the supplied backend action set', async () => {
    const createShip = vi.fn(async () => ok({ backend: 'test' }))
    const app = Fastify({ logger: false })
    await app.register(registerReportV2Routes, {
      actions: { ...mongoV2Actions, createShip },
    })

    const response = await app.inject({
      method: 'POST',
      payload: { data: {} },
      url: '/create_ship',
    })
    await app.close()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ backend: 'test' })
    expect(createShip).toHaveBeenCalledOnce()
  })

  test('passes JSON bodies and headers to report handlers', async () => {
    const app = createApp({ disableLogger: true })

    const response = await app.inject({
      headers: {
        'content-type': 'application/json',
        'x-reporter': 'Reporter/8.1.0',
      },
      method: 'POST',
      payload: {
        data: '{',
      },
      url: '/api/report/v2/create_ship',
    })

    await app.close()

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'data must be valid JSON' })
  })

  test('keeps Fastify client parse errors as 4xx responses', async () => {
    const app = createApp({ disableLogger: true })

    const response = await app.inject({
      headers: {
        'content-type': 'application/json',
      },
      method: 'POST',
      payload: '{',
      url: '/api/report/v2/create_ship',
    })

    await app.close()

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      error: "Body is not valid JSON but content-type is set to 'application/json'",
    })
  })

  test('sets Cloudflare cache headers without serving stale in-process responses', async () => {
    questDistinctMock
      .mockReturnValueOnce({ exec: vi.fn(async () => ['first']) })
      .mockReturnValueOnce({ exec: vi.fn(async () => ['second']) })
    const app = createApp({ disableLogger: true })

    const firstResponse = await app.inject('/api/report/v3/known_quests')
    const secondResponse = await app.inject('/api/report/v3/known_quests')

    await app.close()

    expect(firstResponse.statusCode).toBe(200)
    expect(secondResponse.statusCode).toBe(200)
    expect(firstResponse.json()).toEqual({ quests: ['first'] })
    expect(secondResponse.json()).toEqual({ quests: ['second'] })
    expect(firstResponse.headers['cache-control']).toBe(cloudflareCacheHeaders['Cache-Control'])
    expect(firstResponse.headers['cdn-cache-control']).toBe(
      cloudflareCacheHeaders['CDN-Cache-Control'],
    )
    expect(secondResponse.headers['cache-control']).toBe(cloudflareCacheHeaders['Cache-Control'])
    expect(secondResponse.headers['cdn-cache-control']).toBe(
      cloudflareCacheHeaders['CDN-Cache-Control'],
    )
    expect(questDistinctMock).toHaveBeenCalledTimes(2)
  })

  test('maps AppRequest path from the concrete URL path', () => {
    const request = {
      body: undefined,
      headers: {},
      method: 'POST',
      params: { id: '1' },
      query: {},
      routeOptions: { url: '/api/report/v2/quest/:id' },
      url: '/api/report/v2/quest/1?debug=1',
    }

    expect(toAppRequest(request as never).path).toBe('/api/report/v2/quest/1')
  })

  test('normalizes repeated query params to Fastify default last-value behavior', () => {
    const request = {
      body: undefined,
      headers: {},
      method: 'GET',
      params: {},
      query: {
        afterId: ['bad', '000000000000000000000000'],
      },
      routeOptions: { url: '/api/report/v3/item_improvement_recipes/availability' },
      url: '/api/report/v3/item_improvement_recipes/availability?afterId=bad&afterId=000000000000000000000000',
    }

    expect(toAppRequest(request as never).query).toEqual({
      afterId: '000000000000000000000000',
    })
  })

  test('uses Cloudflare Ray as request id when explicit request ids are absent', async () => {
    const app = createApp({ disableLogger: true })
    app.get('/request-id', async (request) => ({ id: request.id }))

    const response = await app.inject({
      headers: {
        'cf-ray': 'abc123-NRT',
      },
      url: '/request-id',
    })

    await app.close()

    expect(response.json()).toEqual({ id: 'abc123-NRT' })
  })

  test('logs server errors before returning empty 5xx responses', async () => {
    const app = createApp({ disableLogger: true })
    const errorSpy = vi.spyOn(app.log, 'error')
    app.get('/boom', async () => {
      throw new Error('boom')
    })

    const response = await app.inject('/boom')

    await app.close()

    expect(response.statusCode).toBe(500)
    expect(response.body).toBe('')
    expect(errorSpy).toHaveBeenCalledWith({ err: expect.any(Error) }, 'Unhandled request error')
  })
})
