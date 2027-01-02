/**
 * The one script in front of a static site on a Cloudflare Worker. site-deploy.sh stages
 * it, and its run_worker_first list names every path that reaches it; any other request
 * is answered from the site's files and never runs it, a 404 included.
 *
 *   /js/pa-<id>.js, /js/script.js, /api/event   the analytics proxy (shared/plausible.js)
 *   /404, /500, with .html or a final /         404: an error page has no address of its own
 */
import { fromSite, proxyEvent, proxyScript } from './shared/plausible.js'

export const ERROR_PAGE = /^\/(?:404|500)(?:\.html|\/)?$/

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (ERROR_PAGE.test(url.pathname)) {
      const page = await env.ASSETS.fetch(new Request(new URL('/404', url), { method: request.method === 'HEAD' ? 'HEAD' : 'GET' }))
      return fromSite(new Response(page.body, { status: 404, headers: page.headers }))
    }
    const context = { request, env, next: () => env.ASSETS.fetch(request) }
    return url.pathname === '/api/event' ? proxyEvent(context) : proxyScript(context)
  },
}
