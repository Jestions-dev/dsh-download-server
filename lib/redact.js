/**
 * Keep credentials out of everything a caller can read.
 *
 * `download_status` is visible to every session on the machine, and so are the
 * logs. A signed URL carries its permission in the query string, and a private
 * tracker carries a passkey in the path — either one is a credential the moment
 * it is printed. The record keeps the real URL; the view and the log get this.
 */

// Signed-URL parameters are prefixed by the provider (X-Amz-Signature,
// X-Goog-Credential, …), so match the sensitive word at the end of the name
// rather than the whole name.
const SECRET_PARAM = /(?:^|[-_])(?:token|accesstoken|auth|authorization|key|apikey|api_key|sig|signature|passkey|secret|password|pwd|credential|credentials|expires|policy|session|jwt|ticket)$/i

/**
 * @param {string} value
 * @returns {string}
 */
export function redactUrl(value) {
  if (typeof value !== 'string' || value === '') return value
  let url
  try {
    url = new URL(value)
  } catch {
    return value
  }
  let changed = false
  if (url.username || url.password) {
    url.username = url.username ? '***' : ''
    url.password = url.password ? '***' : ''
    changed = true
  }
  if (url.search) {
    const params = url.searchParams
    for (const name of [...params.keys()]) {
      if (SECRET_PARAM.test(name) && params.get(name) !== '***') {
        params.set(name, '***')
        changed = true
      }
    }
  }
  return changed ? url.toString() : value
}

/**
 * Redact every URL inside a free-text message (errors and log lines).
 * @param {string} text
 * @returns {string}
 */
export function redactText(text) {
  if (typeof text !== 'string' || text === '') return text
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactUrl(match))
}

/** @param {string[]} values @returns {string[]} */
export function redactUrls(values) {
  return Array.isArray(values) ? values.map((value) => redactUrl(value)) : values
}
