import { randomBytes } from 'node:crypto'

/**
 * The upload page a person opens from an upload link (send-uploads.ts): pick a
 * file, it is posted to the same URL. Standalone HTML, no app session or
 * assets: the link is the only credential, and its page must not load anything
 * that could read the URL. Own CSP: one nonce'd script, `connect-src 'self'`.
 */
export default defineEventHandler(async (event) => {
  const state = await readUploadSlot(getRouterParam(event, 'slot'))
  const nonce = randomBytes(16).toString('base64')
  setResponseHeaders(event, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
  })

  if (state.state !== 'open') {
    const { statusCode, message } = SLOT_REFUSALS[state.state]
    setResponseStatus(event, statusCode)
    return page(nonce, `<p>${message}</p>`, '')
  }

  const minutes = Math.max(1, Math.round((Date.parse(state.expiresAt) - Date.now()) / 60_000))
  return page(nonce, `
    <p>Choose the file to send. It is checked here, then the assistant can send it once.</p>
    <p class="muted">Photos (JPEG, PNG), PDF, Word, Excel, PowerPoint, or plain text/CSV, up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB. This link expires in about ${minutes} min.</p>
    <input id="file" type="file" accept=".jpeg,${SENDABLE_EXTENSIONS.map(extension => `.${extension}`).join(',')}">
    <button id="send" disabled>Upload</button>
    <p id="status" role="status"></p>`, `
    const file = document.getElementById('file')
    const send = document.getElementById('send')
    const status = document.getElementById('status')
    file.addEventListener('change', () => { send.disabled = !file.files.length })
    send.addEventListener('click', async () => {
      const chosen = file.files[0]
      if (!chosen) return
      send.disabled = true
      status.textContent = 'Uploading…'
      try {
        const response = await fetch(location.pathname, {
          method: 'POST',
          body: chosen,
          headers: { 'x-file-name': encodeURIComponent(chosen.name) },
        })
        const answer = await response.json().catch(() => ({}))
        if (response.ok) {
          status.textContent = 'Uploaded. You can close this page and tell the assistant.'
          file.disabled = true
          return
        }
        status.textContent = answer.statusMessage || answer.message || ('Upload failed (' + response.status + ').')
        send.disabled = response.status === 404 || response.status === 409 || response.status === 410
      } catch {
        status.textContent = 'Upload failed. Check your connection and try again.'
        send.disabled = false
      }
    })`)
})

function page(nonce: string, body: string, script: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Upload a file</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; color: #111; }
  h1 { font-size: 1.25rem; } .muted { color: #555; font-size: .9rem; }
  input, button { display: block; margin: 1rem 0; font: inherit; }
  button { padding: .5rem 1.25rem; background: #111; color: #baf85a; border: 0; border-radius: .375rem; cursor: pointer; }
  button:disabled { opacity: .4; cursor: default; }
</style></head>
<body><h1>Upload a file for Automata</h1>${body}
${script ? `<script nonce="${nonce}">${script}</script>` : ''}
</body></html>`
}
