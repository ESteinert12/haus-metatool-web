// haus-api.js — window.haus fetch shim
// Mirrors the Electron preload.js API exactly, but uses fetch() → Express server.
// Loaded as a <script> in index.html when running in web mode.

;(function () {

  // 2026-12-04: every call used to do `await fetch(...)` then `r.json()` with no check.
  // When the server was down the Cloudflare tunnel answered with an HTML "502 Bad
  // Gateway" page, and the parse failed with `Unexpected token '<', "<!DOCTYPE"...` --
  // which is all intake showed for three songs, with no hint the server was gone.
  // These helpers still THROW on failure (callers like pgQ rely on that), but with a
  // message that says what happened. JSON bodies on any status, e.g. a 401 with
  // {error}, still pass through untouched.
  async function _fetchJson(path, init) {
    let r
    try { r = await fetch(path, init) }
    catch (e) { const err = new Error(`Server unreachable (network error) [${path}]`); err.unreachable = true; throw err }
    const ct = r.headers.get('content-type') || ''
    if (ct.includes('application/json')) return r.json()
    const gateway = r.status === 502 || r.status === 503 || r.status === 504
    const err = new Error(gateway
      ? `Server unreachable (HTTP ${r.status}) -- is the server running? [${path}]`
      : `Server returned a non-JSON response (HTTP ${r.status}) [${path}]`)
    err.unreachable = gateway
    throw err
  }

  // No automatic retry for POSTs: a retried write could be applied twice.
  async function _post(path, body) {
    return _fetchJson(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'include'
    })
  }

  // Reads are safe to repeat, so ride out a short outage (~4.5s) before giving up.
  async function _get(path) {
    let lastErr
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await _fetchJson(path, { credentials: 'include' }) }
      catch (e) {
        lastErr = e
        if (!e.unreachable) throw e
        if (attempt < 2) await new Promise(res => setTimeout(res, (attempt + 1) * 1500))
      }
    }
    throw lastErr
  }

  // ── Filesystem ──────────────────────────────────────────────────────────
  const fs = {
    readDir:     (p)       => _post('/api/fs/read-dir',     { dirPath: p }),
    pathExists:  (p)       => _post('/api/fs/path-exists',  { filePath: p }),
    readFile:    (p)       => _post('/api/fs/read-file',    { filePath: p }),
    writeFile:   (p, c)    => _post('/api/fs/write-file',   { filePath: p, content: c }),
    folderStats: (p)       => _post('/api/fs/folder-stats', { dirPath: p }),
    // One request for an entire client/show folder's lot-folders + drop-folders
    // + each drop-folder's file list, instead of one readDir per folder. Added
    // 2026-10-13 -- the Intake browser was making 100+ individual readDir round
    // trips for a single show, each paying its own express-session lookup
    // against a 3-connection DB pool. Only used in web mode (this file); the
    // Electron preload.js path doesn't have the matching main-process IPC
    // handler yet, so index.html feature-checks for this before using it.
    scanFolders: (rootPath) => _post('/api/intake/scan-folders', { rootPath }),
  }

  // ── Shell ───────────────────────────────────────────────────────────────
  const shell = {
    exec:             (cmd, cwd) => _post('/api/shell/exec',             { cmd, cwd }),
    showInFinder:     (p)        => _post('/api/shell/show-in-finder',   { filePath: p }),
    openExternal:     (url)      => _post('/api/shell/open-external',    { url }),
    appPath:          ()         => _get('/api/shell/app-path'),
    homeDir:          ()         => _get('/api/shell/home-dir'),
    // In web mode the server can't open a native dialog — returns null so
    // the Settings UI falls back to a text input for the path.
    showFolderPicker: ()         => _get('/api/shell/show-folder-picker'),
  }

  // ── AppleScript ─────────────────────────────────────────────────────────
  // Note: only runs on the server machine. Kyle's browser calls go to the
  // server, which runs the script locally — this is intentional.
  async function applescript(script) {
    return _post('/api/applescript', { script })
  }

  // ── FileMaker ───────────────────────────────────────────────────────────
  const fm = {
    login:     (host, db, user, pass)     => _post('/api/fm/login',     { host, database: db, user, pass }),
    logout:    (db)                       => _post('/api/fm/logout',    { database: db }),
    databases: (host, user, pass)         => _post('/api/fm/databases', { host, user, pass }),
    query:     (db, layout, filter, opts) => _post('/api/fm/query',     { database: db, layout, query: filter, options: opts }),
  }

  // ── PostgreSQL ──────────────────────────────────────────────────────────
  const pg = {
    connect: (connStr) => _post('/api/pg/connect', { connStr }),
    query:   (sql, params) => _post('/api/pg/query', { sql, params }),
    status:  ()            => _get('/api/pg/status'),
  }

  // ── Auth ────────────────────────────────────────────────────────────────
  const auth = {
    login:          (username, password)            => _post('/api/auth/login',           { username, password }),
    changePassword: (username, oldPw, newPw)        => _post('/api/auth/change-password', { username, oldPassword: oldPw, newPassword: newPw }),
    logout:         ()                              => _post('/api/auth/logout',          {}),
    me:             ()                              => _get('/api/auth/me'),
  }

  // ── Backblaze B2 ────────────────────────────────────────────────────────
  const b2 = {
    authorize:        (keyId, appKey)                              => _post('/api/b2/authorize',       { keyId, appKey }),
    status:           ()                                           => _get('/api/b2/status'),
    listBuckets:      ()                                           => _get('/api/b2/list-buckets'),
    listFiles:        (bucketId, prefix, maxCount)                 => _post('/api/b2/list-files',      { bucketId, prefix, maxCount }),
    getDownloadToken: ()                                           => _get('/api/b2/download-token'),
    getUploadUrl:     (bucketId)                                   => _post('/api/b2/get-upload-url',  { bucketId }),
    downloadFile:     (url, destPath)                              => _post('/api/b2/download-file',   { url, destPath }),

    // uploadFile: in web mode the browser must send the file as multipart form data
    // Caller still passes (uploadUrl, uploadAuth, filePath, b2FileName, mimeType) —
    // but filePath here is a File object (from an <input type="file"> or drag-drop).
    uploadFile: async (uploadUrl, uploadAuthToken, fileOrPath, b2FileName, mimeType) => {
      const fd = new FormData()
      fd.append('uploadUrl',        uploadUrl)
      fd.append('uploadAuthToken',  uploadAuthToken)
      fd.append('b2FileName',       b2FileName)
      fd.append('mimeType',         mimeType || 'application/octet-stream')
      // fileOrPath is EITHER a File/Blob (drag-and-drop upload) OR an absolute
      // path string (intake, which knows where the file already is on disk).
      // `new Blob([aString])` wraps the PATH TEXT as the payload, so every B2
      // object uploaded from intake was ~130 bytes of file path instead of audio.
      // A path is sent as a path; the server reads it from disk.
      if (typeof fileOrPath === 'string') {
        fd.append('filePath', fileOrPath)
      } else {
        fd.append('file', fileOrPath instanceof Blob ? fileOrPath : new Blob([fileOrPath]))
      }
      return _fetchJson('/api/b2/upload-file', { method: 'POST', body: fd, credentials: 'include' })
    }
  }

  // ── Audio streaming helper ───────────────────────────────────────────────
  // Returns a URL the browser can use directly in <audio src="">
  // instead of reading the file from disk.
  function audioUrl(filePath) {
    // Hex-encode the path — only 0-9a-f, nothing Cloudflare WAF or query parsers can touch
    const hex = Array.from(new TextEncoder().encode(filePath), b => b.toString(16).padStart(2, '0')).join('')
    return `/api/audio/stream?h=${hex}&_=${Date.now()}`
  }

  // ── Expose as window.haus ───────────────────────────────────────────────
  window.haus = { fs, shell, applescript, fm, pg, auth, b2, audioUrl }

  // ── Session check on load ───────────────────────────────────────────────
  // The login screen logic in index.html calls window.haus.auth.login().
  // On page load we check if there's already a server-side session active
  // and expose it so the app can skip the login screen.
  window.__hausCheckSession = async function () {
    try {
      const r = await fetch('/api/auth/me')
      const { user } = await r.json()
      return user || null
    } catch { return null }
  }

})()
