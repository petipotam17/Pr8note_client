/**
 * Faux portail MonLycée partagé par les tests : connexion Keycloak, retour
 * OAuth et session du portail, sans réseau réel. `createMonlyceePortal` sert
 * aussi bien de `fetchImpl` complet (tests de la connexion) que d'hôte au sein
 * d'un double combiné (mesure de la première invocation).
 */
import assert from 'node:assert/strict'

export const monlyceeStart =
  'https://psn.monlycee.net/oauth2/start?rd=https%3A%2F%2Fpsn.monlycee.net%2F'
export const monlyceeAuth =
  'https://auth.monlycee.net/realms/TWIDF/protocol/openid-connect/auth?client_id=psn-web-een'
export const monlyceeAction =
  'https://auth.monlycee.net/realms/TWIDF/login-actions/authenticate?session_code=abc&amp;execution=def&amp;client_id=psn-web-een&amp;tab_id=ghi'

export function monlyceeLoginPage(error = '') {
  return `<!doctype html><html><body>
    <form id="kc-form-login" action="${monlyceeAction}" method="post">
      <input name="username" />
      <input name="password" type="password" />
      <input type="hidden" id="id-hidden-input" name="credentialId" value="" />
      <input type="hidden" name="login" value="Se connecter" />
    </form>
    ${error ? `<div id="kc-error-message">${error}</div>` : ''}
  </body></html>`
}

export function monlyceeResponse(
  status,
  { location = '', cookies = [], body = '', type = 'text/html' } = {},
) {
  const headers = new Headers({ 'Content-Type': type })
  if (location) headers.set('Location', location)
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return new Response(body, { status, headers })
}

/**
 * @param {{ invalid?: boolean, username?: string, password?: string }} options
 * @returns {{ handle: (url: string, init?: object) => Promise<Response>,
 *             handles: (url: string) => boolean,
 *             calls: { url: string, init: object }[] }}
 */
export function createMonlyceePortal({ invalid = false, username = 'camille.durand', password = 'secret' } = {}) {
  const calls = []

  const handle = async (url, init = {}) => {
    const target = String(url)
    calls.push({ url: target, init })
    if (target.startsWith(monlyceeStart)) {
      return monlyceeResponse(302, {
        location: monlyceeAuth,
        cookies: ['_oauth2_proxy_csrf=csrf-1; Path=/; Domain=monlycee.net; Secure; HttpOnly'],
      })
    }
    if (target.startsWith(monlyceeAuth)) {
      return monlyceeResponse(200, {
        body: monlyceeLoginPage(),
        cookies: [
          'AUTH_SESSION_ID=session-1; Path=/realms/TWIDF/; Secure; HttpOnly',
          'KC_RESTART=restart-1; Path=/realms/TWIDF/; Secure; HttpOnly',
        ],
      })
    }
    if (target.startsWith('https://auth.monlycee.net/realms/TWIDF/login-actions/authenticate')) {
      assert.equal(init.method, 'POST')
      assert.match(String(init.headers.get('Cookie')), /AUTH_SESSION_ID=session-1/)
      assert.match(String(init.body), new RegExp(`username=${username}`))
      assert.match(String(init.body), new RegExp(`password=${password}`))
      if (invalid) {
        return monlyceeResponse(200, { body: monlyceeLoginPage('Invalid username or password.') })
      }
      return monlyceeResponse(302, {
        location: 'https://psn.monlycee.net/oauth2/callback?code=code-1&state=state-1',
        cookies: ['KEYCLOAK_IDENTITY=keycloak-1; Path=/realms/TWIDF/; Secure; HttpOnly'],
      })
    }
    if (target.startsWith('https://psn.monlycee.net/oauth2/callback')) {
      assert.doesNotMatch(String(init.headers.get('Cookie') || ''), /KEYCLOAK_IDENTITY/)
      return monlyceeResponse(302, {
        location: 'https://psn.monlycee.net/',
        cookies: [
          '_oauth2_proxy_csrf=csrf-1; Path=/; Domain=monlycee.net; Secure; HttpOnly',
          '_oauth2_proxy=portal-session; Path=/; Domain=monlycee.net; Secure; HttpOnly',
        ],
      })
    }
    if (target === 'https://psn.monlycee.net/') {
      assert.match(String(init.headers.get('Cookie')), /_oauth2_proxy=portal-session/)
      assert.doesNotMatch(String(init.headers.get('Cookie')), /AUTH_SESSION_ID/)
      return monlyceeResponse(200, { body: '<html><body>MonLycée</body></html>' })
    }
    if (target === 'https://psn.monlycee.net/oauth2/userinfo') {
      return monlyceeResponse(200, {
        type: 'application/json',
        body: JSON.stringify({
          preferredUsername: username,
          given_name: 'Camille',
          family_name: 'Durand',
          email: 'camille.durand@example.fr',
          className: 'Terminale 4',
          establishment: 'Lycée Victor Hugo',
        }),
      })
    }
    throw new Error(`Requête MonLycée inattendue : ${target}`)
  }

  const handles = (url) => {
    try {
      return /monlycee\.net$/.test(new URL(String(url)).hostname)
    } catch {
      return false
    }
  }

  return { handle, handles, calls }
}
