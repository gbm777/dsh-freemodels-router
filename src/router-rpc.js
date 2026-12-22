/**
 * Read-only Connection RPC bridge for the Freemodels model-library panel.
 *
 * Wire format matches @deepseek-ai/dsh-client-connection:
 *   request  { type: 'client-request', rpcId, method, payload }
 *   response { type: 'server-response', rpcId, result: { ok: true, value } | { ok: false, error } }
 *
 * The route is registered on the host's existing loopback webServer, behind
 * the Host/Origin + browser-auth fence the app's own RPC endpoints use.
 * Endpoints:
 *   - `get`        read-only routing state
 *   - `annotate`   set/clear manual free override and priority pin for a model
 *   - `reactivate` clear cooldown/quota/probe penalties for a model
 *
 * @module dsh-freemodels-router/router-rpc
 */

export const ROUTER_RPC_CHANNEL = '/freemodels-router-state'
export const ROUTER_RPC_ENDPOINTS = Object.freeze(['get', 'annotate', 'reactivate'])

const MAX_BODY_BYTES = 65_536

function fullResponse(rpcId, result) {
  return { type: 'server-response', rpcId, result }
}

function errorResult(code, message, details) {
  return { ok: false, error: { code, message, details: details ?? {} } }
}

function writeJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

async function readEnvelope(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return { ok: false, status: 413, detail: 'request body too large' }
    chunks.push(chunk)
  }
  let body
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return { ok: false, status: 400, detail: 'body is not JSON' }
  }
  if (body == null || typeof body !== 'object' || body.type !== 'client-request'
    || typeof body.rpcId !== 'string' || body.rpcId.length === 0
    || typeof body.method !== 'string') {
    return { ok: false, status: 400, detail: 'invalid envelope' }
  }
  return { ok: true, rpcId: body.rpcId, method: body.method, payload: body.payload }
}

/**
 * Build the endpoint dispatcher and its HTTP route.
 *
 * @param objects.getView synchronous (or async) producer of the routing view
 * @param objects.actions optional { annotate, reactivate } handlers
 * @param objects.getFence optional () => connection service for requestRejection
 * @param objects.log optional logger
 * @returns {{handle: (endpoint:string, payload?:object)=>Promise<object>, route: object}}
 */
export function createRouterRpc({ getView, actions = {}, getFence = () => undefined, log = {} }) {
  const runAction = async (name, payload) => {
    const handler = actions?.[name]
    if (typeof handler !== 'function') {
      return errorResult('unknown-endpoint', `no such endpoint: ${name}`)
    }
    const value = await handler(payload)
    if (value && typeof value === 'object' && typeof value.ok === 'boolean') return value
    return { ok: true, value }
  }
  const handle = async (endpoint, payload) => {
    try {
      if (!ROUTER_RPC_ENDPOINTS.includes(endpoint)) {
        return errorResult('unknown-endpoint', `no such endpoint: ${endpoint}`)
      }
      if (endpoint === 'get') {
        const value = await getView()
        return { ok: true, value }
      }
      return await runAction(endpoint, payload)
    } catch (error) {
      log.warn?.(`freemodels: routing-state rpc failed: ${error?.message || error}`)
      return errorResult('internal', String(error?.message ?? error).slice(0, 300))
    }
  }

  const route = {
    kind: 'prefix',
    path: ROUTER_RPC_CHANNEL,
    handler: async (req, res) => {
      try {
        const fence = getFence()
        if (fence && typeof fence.requestRejection === 'function') {
          let code
          try {
            code = fence.requestRejection(req)
          } catch {
            code = 403
          }
          if (code != null && code !== false) {
            writeJson(res, typeof code === 'number' ? code : 403, { error: 'unauthorized' })
            return
          }
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' })
          res.end()
          return
        }
        const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
        if (contentType !== 'application/json') {
          res.writeHead(415)
          res.end('content type must be application/json')
          return
        }
        const envelope = await readEnvelope(req)
        if (!envelope.ok) {
          res.writeHead(envelope.status)
          res.end(envelope.detail)
          return
        }
        let result
        try {
          result = await handle(envelope.method, envelope.payload)
        } catch (error) {
          result = errorResult('internal', String(error?.message ?? error).slice(0, 300))
        }
        writeJson(res, 200, fullResponse(envelope.rpcId, result ?? errorResult('internal', 'no result')))
      } catch (error) {
        try {
          writeJson(res, 500, errorResult('internal', String(error?.message ?? error).slice(0, 300)))
        } catch { /* response already closed */ }
      }
    },
  }

  return { handle, route }
}

export default createRouterRpc
