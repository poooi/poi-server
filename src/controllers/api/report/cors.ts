import { type FastifyInstance } from 'fastify'

const extensionOrigin =
  /^(?:moz-extension:\/\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|chrome-extension:\/\/[a-p]{32})$/

export const registerReportCors = (app: FastifyInstance) => {
  app.addHook('onRequest', async (request, reply) => {
    if (request.method !== 'POST') return

    reply.header('Vary', 'Origin')
    const { origin } = request.headers
    if (origin && extensionOrigin.test(origin)) {
      reply.header('Access-Control-Allow-Origin', origin)
    }
  })

  app.addHook('onRoute', ({ method, routePath }) => {
    if (method !== 'POST') return

    app.options(routePath, async (request, reply) => {
      reply.header('Vary', 'Origin, Access-Control-Request-Method')
      const { origin } = request.headers
      if (
        origin &&
        extensionOrigin.test(origin) &&
        request.headers['access-control-request-method'] === 'POST'
      ) {
        reply.header('Access-Control-Allow-Origin', origin)
        reply.header('Access-Control-Allow-Methods', 'POST')
        reply.header('Access-Control-Allow-Headers', 'Content-Type, X-Reporter')
        reply.header('Access-Control-Max-Age', '86400')
      }
      return reply.code(204).send()
    })
  })
}
