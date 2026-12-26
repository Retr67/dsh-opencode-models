// Sensitive WebUI endpoints accept only this plugin's same-origin fetches.
// Browsers omit Origin on normal same-origin GET. Never trust forwarded headers.
export function fromPanel(req, marker, allowedOrigin) {
  const h = req.headers || {}
  if (h['x-dsh-plugin'] !== marker || typeof h.host !== 'string') return false
  if (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin') return false
  const protocol = req.socket?.encrypted ? 'https:' : 'http:'
  try {
    if (!/^(?:\[::1\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.test(h.host)) return false
    const target = new URL(protocol + '//' + h.host)
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    const peer = req.socket?.remoteAddress
    const loopback = !peer || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)
    let expected = target.origin
    if (!local || !loopback) {
      if (typeof allowedOrigin !== 'string') return false
      const remote = new URL(allowedOrigin)
      if (remote.protocol !== 'https:' || remote.origin !== allowedOrigin ||
          remote.origin !== new URL('https://' + h.host).origin) return false
      expected = remote.origin
    }
    return h.origin === expected || (req.method === 'GET' && h.origin === undefined)
  } catch {
    return false
  }
}
