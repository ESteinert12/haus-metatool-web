// api.js — HAUS Workspace web server (the entrypoint; see package.json main/start)
// Run with: node api.js
// Then open http://localhost:9999 (or the Cloudflare tunnel, app.hausmusicplayer.com)

// Exit on an uncaught exception rather than logging and carrying on. A failed
// listen() (EADDRINUSE, when a second instance starts) used to be logged and then
// IGNORED: the process kept running, connected to Postgres, and started a SECOND
// staging watcher on the same Dropbox folder, so every drop was processed twice.
// A process that cannot serve should die so it is visibly gone.
process.on('uncaughtException', e => {
  console.error('uncaughtException:', e.message, e.stack)
  // Neon drops idle/in-flight connections during its own autosuspend/cold-start
  // cycle ("Connection terminated unexpectedly", also ECONNRESET/ETIMEDOUT/"starting
  // up"/"shutting down") -- this is expected and already treated as non-fatal and
  // retried everywhere a query is actually awaited in this file (see the
  // sessionPool retry wrapper above and the main pool's _pgRetry), and as
  // "(handled)" on every pool's own 'error' listener (see /api/pg/connect's
  // newPool.on('error', ...) comment). It should never reach this point and kill
  // the whole server -- but on 2026-10-21 it did, crash-looping the server on
  // every restart that happened to land while Neon was still waking up, which is
  // worse than the EADDRINUSE/duplicate-listener failure mode this handler exists
  // to guard against. Only this specific, well-understood transient class is
  // spared here; anything else still exits immediately, unchanged.
  const transientNeon = /terminated unexpectedly|ECONNRESET|ETIMEDOUT|starting up|shutting down/i.test(e?.message || '')
  if (transientNeon) {
    console.warn('[uncaughtException] transient Postgres/Neon connection drop -- treating as non-fatal, not exiting')
    return
  }
  // A write to a socket/pipe the other end already closed (a browser tab or the
  // Cloudflare tunnel dropping mid-response, or a closed stdout/stderr pipe) throws
  // 'write EPIPE' on a stream no code path of ours owns. On 2026-12-04 one of these
  // killed the server in the middle of an onboarding batch, and every song after it
  // failed. It affects only that one dead connection, so it is non-fatal. Narrow on
  // purpose: only code EPIPE from a write syscall; everything else still exits.
  if (e && e.code === 'EPIPE' && e.syscall === 'write') {
    console.warn('[uncaughtException] write EPIPE (peer closed the connection) -- non-fatal, not exiting')
    return
  }
  process.exit(1)
})
// Rejections stay non-fatal - one failed query should not kill the server - but
// they are logged with a stack so they are traceable.
process.on('unhandledRejection', e => {
  console.error('unhandledRejection:', e && e.stack ? e.stack : e)
})

require('dotenv').config()

const { normalizeShowAlias, resolveShowId, extractLeadingShowCode, lookupShowId, addShowAlias } = require('./shows.js')
const { resolveRoyaltyLineEpisode } = require('./royalty-episode-match.js')

const express    = require('express')
const session    = require('express-session')
const crypto     = require('crypto')
const fs         = require('fs')
const path       = require('path')
const os         = require('os')
const https      = require('https')
const http       = require('http')
const { exec, execSync, spawn } = require('child_process')
const { Pool }   = require('pg')
const multer     = require('multer')
const IntakeIntegration = require('./intake-integration.js')
const { parseCueSheetFile, matchCueToTitles, normTitle, normTitleStrict, titleToCamelKey } = require('./cue-sheet-import.js')
const { parseRoyaltyStatementFile, parseEpisodeReferenceFile, matchLineToTitles, readRawRowsPreview, parseWithManualMapping } = require('./royalty-import.js')

const compression = require('compression')

const app    = express()
const PORT   = process.env.PORT || 9999 
const upload = multer({ dest: os.tmpdir() })

// ─── Middleware ────────────────────────────────────────────────────────────
// Gzip/deflate every compressible response. index.html alone is ~1MB of inline
// JS served with no-cache below (so every load re-transfers it); this was the
// single largest fix for "the app is slow to load" -- confirmed by direct read,
// there was no compression anywhere in this codebase before this line existed.
app.use(compression())
app.use(express.json({ limit: '50mb' }))
app.use(express.urlencoded({ extended: true }))

// ✅ SECURITY: Load session secret from environment variable
// No fallback secret. A published fallback is the same as no secret at all: anyone
// with the repo can forge a session cookie. Refuse to start instead.
const sessionSecret = process.env.SESSION_SECRET
if (!sessionSecret) {
  console.error('FATAL: SESSION_SECRET is not set. Generate one with:')
  console.error('  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"')
  console.error('and put it in .env (local) or the Vercel project env vars (deployed).')
  process.exit(1)
}

// secure:true off a real HTTPS origin. Local dev over plain http sets HAUS_INSECURE_COOKIE=1.
const secureCookie = process.env.HAUS_INSECURE_COOKIE !== '1'

// Session store. express-session's default MemoryStore loses every login on
// restart (the 5am/5pm restart job would log everyone out) and cannot be shared
// across processes. Persist sessions in Postgres instead, through a small pool
// of its own -- the main pgPool is torn down and rebuilt on reconnect, which
// would strand a store holding a reference to it. Falls back to MemoryStore
// (loudly) if DATABASE_URL or the connect-pg-simple package is missing, so a
// merge without `npm install` degrades instead of refusing to boot.
let sessionStore = undefined
try {
  if (process.env.DATABASE_URL) {
    const PgSession = require('connect-pg-simple')(session)
    const sessionPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 3,
      keepAlive: true,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
    sessionPool.on('error', err => console.warn('[session-pool] error:', err.message))
    // connect-pg-simple makes ONE attempt per session lookup. When Neon has dropped a
    // pooled connection ("Connection terminated unexpectedly" / ECONNRESET) that single
    // attempt fails and the request dies with an HTML error page, even though a fresh
    // connection would work. Session queries are idempotent (SELECT, upsert, DELETE), so
    // a repeat is safe.
    //
    // 2026-10-14: this used to retry only ONCE, immediately, with no delay -- which still
    // failed in production when Neon needed a moment to actually come back (autosuspend/
    // cold-start "starting up", not just a one-off dropped socket), because the instant
    // retry landed on a connection that still wasn't ready. Brought up to the same
    // resilience as the main pool's _pgRetry: several attempts with exponential backoff,
    // and the same broadened transient-error match (also catches "starting up"/"shutting
    // down"/ENOTFOUND/timeout/socket, not just the four exact strings this used to check).
    {
      const _sessQuery = sessionPool.query.bind(sessionPool)
      const SESSION_POOL_ATTEMPTS = 4
      sessionPool.query = async function (...args) {
        if (typeof args[args.length - 1] === 'function') return _sessQuery(...args)  // callback style: leave alone
        let lastErr
        for (let attempt = 0; attempt < SESSION_POOL_ATTEMPTS; attempt++) {
          try {
            return await _sessQuery(...args)
          } catch (e) {
            lastErr = e
            const transient = /terminated|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|Connection|socket|starting up|shutting down|timeout/i.test(e?.message || '')
            if (!transient || attempt === SESSION_POOL_ATTEMPTS - 1) throw e
            const wait = 1000 * Math.pow(2, attempt)
            console.warn(`[session-pool] transient error (${e.message}) -- retry ${attempt + 1}/${SESSION_POOL_ATTEMPTS - 1} in ${wait}ms`)
            await new Promise(r => setTimeout(r, wait))
          }
        }
        throw lastErr
      }
    }
    sessionStore = new PgSession({
      pool: sessionPool,
      tableName: 'user_sessions',
      createTableIfMissing: true,
      pruneSessionInterval: 60 * 60
    })
    console.log('[session] using Postgres session store (table user_sessions)')
  } else {
    console.warn('[session] DATABASE_URL not set -- using in-memory sessions (lost on restart)')
  }
} catch (e) {
  console.warn('[session] could not start Postgres session store, using in-memory sessions:', e.message)
  sessionStore = undefined
}

app.use(session({
  store: sessionStore,
  // The cookie has a fixed 7-day maxAge (not rolling), so the row's expiry never
  // needs extending -- skipping touch saves one UPDATE per request.
  disableTouch: true,
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    secure: secureCookie,
    sameSite: 'lax'
  }
}))
if (secureCookie) app.set('trust proxy', 1)   // Vercel/Cloudflare terminate TLS upstream

// Baseline security response headers. No new dependency (helmet) pulled in for
// this -- it's four headers, not worth the extra package. CSP is intentionally
// left out: every page here is one big inline <script>/<style> file, and a CSP
// strict enough to matter would need 'unsafe-inline' anyway, which defeats the
// point -- a real CSP is a follow-up that needs the inline JS extracted first.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  if (secureCookie) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains')
  next()
})

// Always revalidate with the server (never serve a stale copy from the
// browser's cache without asking first), but allow a conditional GET so an
// unchanged file gets a 304 (no body) instead of the full bytes every time.
// This used to be "no-store" (no caching at all, ever) -- changed because
// index.html alone is ~1MB and was being fully re-transferred on every single
// load/refresh with no compression and no way to skip re-sending unchanged
// bytes. res.sendFile() below already sets ETag/Last-Modified by default, so
// the browser still asks on every request; it just doesn't pay for a full
// re-download when nothing changed.
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  next()
})

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'))
})
app.get('/index.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'))
})
app.get('/haus-api.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'haus-api.js'))
})

// Static serving used to be express.static(__dirname), which published the entire
// repository over HTTP with no login: GET /mydatabase.bak returned the 7 MB database
// backup and GET /api.js returned this file, connection string and all. Serve only
// the handful of things the browser actually asks for.
app.use('/assets', express.static(path.join(__dirname, 'assets')))
for (const f of ['b2-missing-files-checker.js', 'rename-validation.js', 'ebr-shared.js', 'producer.html', 'client-portal.html', 'welcome.html', 'reset-password.html', 'guest.html']) {
  app.get('/' + f, (req, res) => res.sendFile(path.join(__dirname, f)))
}

// ─── Auth guard ────────────────────────────────────────────────────────────
// Public means "reachable with no login at all", so the list is method-aware:
// GET /cfg/server-paths is read by loadCfg() before the login screen appears,
// but POST /cfg/server-paths rewrites the server's folder config and is not public.
//
// Removed from this list, and why:
//   /fs/*              arbitrary file read/write on the host (see _safeRead/_safeWrite)
//   /pg/connect        repointed the server's pool at any Postgres the caller named
//   /shell/*           open-external and show-in-finder act on the host desktop
//   /b2/*              nine routes, several of which mutate the bucket
const PUBLIC_ROUTES = [
  'POST /auth/login',
  'GET /auth/me',
  'GET /pg/status',
  'GET /cfg/server-paths',
  // The landing page for an admin-approved reset link (reset-password.html) --
  // deliberately NOT scoped to haus_users; see that endpoint's own comment.
  'POST /password-reset/complete',
  // Guest catalog browse (guest.html) -- fully anonymous, no session of any
  // kind required. Read-only, metadata-only (title/key/bpm/mood/genre), same
  // fields and query shape as the existing client-portal library search --
  // no licensing, pricing, writer, or financial data exposed here, and no
  // audio streaming (client-portal.html itself has none yet either, so this
  // doesn't add a new capability beyond what paying clients already get).
  'GET /public/catalog'
]
// Routes that can do damage no amount of SQL could reproduce: host side effects,
// bucket mutations, and config the whole team shares. Admin only.
const ADMIN_ROUTES = [
  'POST /pg/query',
  'GET /show-codes',
  'POST /show-codes',
  'POST /shell/exec',
  'POST /applescript',
  'POST /fs/write-file',
  'POST /cfg/server-paths',
  'POST /pg/connect',
  'POST /db/migrate-client-ids',
  'POST /clients/import-csv',
  'POST /b2/upload-file',
  'POST /b2/get-upload-url',
  'POST /b2/rebuild-stem-keys',
  'GET /b2/heal',
  'GET /b2/hide-strays',
  'POST /b2/hide-keys',
  'POST /b2/rekey-sku',
  'GET /b2/relocate-strays',
  'GET /b2/repair',
  'GET /b2/recover-broken',
  'GET /b2/recovery-from-dropbox',
  'GET /b2/batch-upload-shipping',
  'GET /b2/stub-audit-refresh',
  'GET /finances/summary'
]

// Client Portal logins (producers/clients) are a separate identity from
// haus_users admin logins — req.session.portalUser, never req.session.user.
// A portal login must never satisfy the admin guard below, or vice versa.
const PORTAL_PUBLIC_ROUTES = [
  'POST /portal/auth/login',
  'GET /portal/auth/me',
  'POST /portal/request-reset'
]

// Writer/composer portal (producer.html) -- a third identity, same isolation
// rule as the client portal above: req.session.writerUser, never .user or
// .portalUser, so none of the three logins can satisfy either other guard.
const WRITER_PORTAL_PUBLIC_ROUTES = [
  'POST /writer-portal/auth/login',
  'GET /writer-portal/auth/me',
  'POST /writer-portal/request-reset'
]

app.use('/api', (req, res, next) => {
  const sig = `${req.method} ${req.path}`

  if (req.path.startsWith('/portal/')) {
    if (PORTAL_PUBLIC_ROUTES.includes(sig)) return next()
    if (!req.session?.portalUser) return res.status(401).json({ ok: false, error: 'Not logged in' })
    return next()
  }

  if (req.path.startsWith('/writer-portal/')) {
    if (WRITER_PORTAL_PUBLIC_ROUTES.includes(sig)) return next()
    if (!req.session?.writerUser) return res.status(401).json({ ok: false, error: 'Not logged in' })
    return next()
  }

  if (PUBLIC_ROUTES.includes(sig)) return next()
  if (!req.session?.user) return res.status(401).json({ ok: false, error: 'Not logged in' })
  // Royalty tracker: real dollar figures, admin-only per Erik's 2026-11-04 call
  // (see claude/handoff-2026-11-04-royalty-tracker-decisions-and-worktree-cleanup.md,
  // item 5). Prefix-matched rather than listed in ADMIN_ROUTES because several of
  // these routes carry a path param (:id) that ADMIN_ROUTES' exact-string match
  // can't express -- same startsWith() style already used above for the portal
  // guards, not a new pattern.
  const isRoyaltyRoute = req.path === '/royalties' || req.path.startsWith('/royalties/') ||
                         req.path === '/episode-reference' || req.path.startsWith('/episode-reference/')
  // Cue sheet deletion: admin-only, same reasoning as the royalty tracker above
  // (destructive, can't be expressed in ADMIN_ROUTES' exact-string match because
  // of the :id param) -- GET /cue-sheets* stays open to everyone, only the
  // DELETE verb is gated. Erik's call, 2026-11-11.
  const isCueSheetDeleteRoute = req.method === 'DELETE' &&
                         (req.path === '/cue-sheets' || req.path.startsWith('/cue-sheets/'))
  // Password-reset review queue: admin-only, same reasoning (carries a :id param).
  const isResetAdminRoute = req.path.startsWith('/admin/reset-requests')
  // Shows management (create/rename a show, add a hand-made episode): admin-
  // only, same reasoning as the royalty tracker/cue-sheet deletes above --
  // renaming or recoding a show ripples into cue-sheet and royalty episode
  // matching project-wide, so a non-admin account shouldn't be able to do it
  // unsupervised. Prefix-matched because PATCH /shows/:id and
  // POST /shows/:id/episodes carry an :id param; GET-ing the existing Shows
  // section still goes through /api/pg/query like everything else, so this
  // doesn't touch that read path.
  const isShowAdminRoute = req.path === '/shows' || req.path.startsWith('/shows/')
  // EBR: admin-only per Erik's 2026-12-15 call (MusicMark registration exports
  // touch real submission state -- same reasoning as the royalty tracker and
  // shows-management gates above). Prefix-matched because the dedicated EBR
  // routes don't share one exact path (claim-export-sequence, auto-export-lot,
  // fetch-acks-from-ftp). This does NOT cover the generic reads the EBR screen
  // also makes (lot list, title search, gap list, etc.) -- those go through
  // the shared /api/pg/query route, which is already in ADMIN_ROUTES above and
  // has been since before this change, so they were already admin-gated.
  const isEbrAdminRoute = req.path.startsWith('/ebr/')
  if ((ADMIN_ROUTES.includes(sig) || isRoyaltyRoute || isCueSheetDeleteRoute || isResetAdminRoute || isShowAdminRoute || isEbrAdminRoute) && req.session.user.role !== 'admin') {
    console.warn(`[authz] ${req.session.user.username} denied ${sig} (role=${req.session.user.role})`)
    return res.status(403).json({ ok: false, error: 'Admin only' })
  }
  next()
})

// ─── Helpers ──────────────────────────────────────────────────────────────
// Legacy scheme: unsalted sha256 with a fixed prefix. A fixed prefix is a pepper,
// not a salt — identical passwords hash identically and the whole space is
// brute-forceable at GPU speed. Kept only to verify an old hash once, at which
// point the row is rewritten in the new format. Never used to write a new hash.
function _legacyHash(pw) {
  return crypto.createHash('sha256').update('haus-workspace:' + pw).digest('hex')
}

// scrypt, per-user random salt. Stored as: scrypt$<N>$<saltHex>$<keyHex>
const _SCRYPT_N = 16384
function _hashPassword(pw) {
  const salt = crypto.randomBytes(16)
  const key  = crypto.scryptSync(pw, salt, 64, { N: _SCRYPT_N, r: 8, p: 1 })
  return `scrypt$${_SCRYPT_N}$${salt.toString('hex')}$${key.toString('hex')}`
}

// Constant-time verify. Returns { ok, needsUpgrade }.
function _verifyPassword(pw, stored) {
  if (typeof stored !== 'string' || !stored) return { ok: false, needsUpgrade: false }
  if (stored.startsWith('scrypt$')) {
    const [, nStr, saltHex, keyHex] = stored.split('$')
    try {
      const key = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64, { N: parseInt(nStr, 10), r: 8, p: 1 })
      const exp = Buffer.from(keyHex, 'hex')
      return { ok: key.length === exp.length && crypto.timingSafeEqual(key, exp), needsUpgrade: false }
    } catch { return { ok: false, needsUpgrade: false } }
  }
  const a = Buffer.from(_legacyHash(pw), 'utf8')
  const b = Buffer.from(stored, 'utf8')
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b)
  return { ok, needsUpgrade: ok }
}

// A fixed-cost dummy verify so "no such account" and "wrong password" take the
// same amount of time to answer -- otherwise an attacker can tell which emails
// or usernames exist just by timing the response, since the real check below
// never runs scrypt at all for a row that doesn't exist.
const _DUMMY_HASH = _hashPassword('not-a-real-password-used-only-for-timing-safety')

// ─── Login throttling (brute-force protection) ─────────────────────────────
// Account-level and IP-level failure counters, persisted in Postgres rather
// than in memory -- same reasoning as the session store above: this runs as a
// Vercel serverless function, so an in-memory counter would reset on every
// cold start and wouldn't be shared across concurrent instances anyway.
const LOGIN_FAIL_WINDOW_SEC   = 15 * 60  // a burst of failures older than this no longer counts
const ACCOUNT_LOCK_THRESHOLD  = 6        // failed attempts against one account...
const ACCOUNT_LOCK_SEC        = 15 * 60  // ...before that account is locked out for this long
const IP_LOCK_THRESHOLD       = 25       // failed attempts from one IP across any account(s)...
const IP_LOCK_SEC             = 15 * 60  // ...before that IP is locked out for this long

async function _throttleStatus(scope, key) {
  if (!pgPool) return { locked: false }
  try {
    const r = await _pgRetry(
      `SELECT locked_until FROM login_throttle WHERE scope=$1 AND throttle_key=$2`,
      [scope, key], 'throttle-status')
    const row = r.rows[0]
    if (row && row.locked_until && new Date(row.locked_until) > new Date()) {
      return { locked: true, retryAfterSec: Math.max(1, Math.ceil((new Date(row.locked_until) - Date.now()) / 1000)) }
    }
  } catch (e) { console.warn('[throttle] status check failed:', e.message) }
  return { locked: false }
}
async function _throttleFail(scope, key, threshold, lockSec) {
  if (!pgPool) return
  try {
    await _pgRetry(`
      INSERT INTO login_throttle (scope, throttle_key, fail_count, last_failed_at, locked_until)
      VALUES ($1, $2, 1, now(), NULL)
      ON CONFLICT (scope, throttle_key) DO UPDATE SET
        fail_count = CASE
          WHEN login_throttle.last_failed_at < now() - ($3 * interval '1 second') THEN 1
          ELSE login_throttle.fail_count + 1
        END,
        last_failed_at = now(),
        locked_until = CASE
          WHEN (CASE WHEN login_throttle.last_failed_at < now() - ($3 * interval '1 second') THEN 1 ELSE login_throttle.fail_count + 1 END) >= $4
          THEN now() + ($5 * interval '1 second')
          ELSE login_throttle.locked_until
        END
    `, [scope, key, LOGIN_FAIL_WINDOW_SEC, threshold, lockSec], 'throttle-fail')
  } catch (e) { console.warn('[throttle] record-failure failed:', e.message) }
}
async function _throttleClear(scope, key) {
  if (!pgPool) return
  await _pgRetry(`DELETE FROM login_throttle WHERE scope=$1 AND throttle_key=$2`, [scope, key], 'throttle-clear').catch(() => {})
}
// Session fixation hardening: issue a brand-new session id on every successful
// login instead of reusing whatever session id the client walked in with.
// Promise-wrapped since express-session's regenerate() is callback-based.
function _regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(err => err ? reject(err) : resolve())
  })
}

// ─── Password reset (client portal + composer portal only, see migration
// comment on password_reset_requests for why haus_users is excluded) ───────
const RESET_TOKEN_TTL_SEC = 60 * 60       // link is good for 1 hour after an admin approves it
const RESET_REQUEST_ACCOUNT_THRESHOLD = 3 // a person mashing the button doesn't need 3 separate rows
const RESET_REQUEST_IP_THRESHOLD = 10
const RESET_REQUEST_WINDOW_SEC = 15 * 60

function _genResetToken() {
  return crypto.randomBytes(32).toString('hex')
}
function _hashResetToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

// ─── Filesystem access control ─────────────────────────────────────────────
// Every /api/fs/* handler resolves its caller-supplied path through one of these.
// Writes are confined to the four configured working folders, tmp, and ~/Downloads
// (where the lot export defaults) — an app that files deliverables into Dropbox has
// no reason to write anywhere else. Reads are the same set plus the app dir, for the
// migration .sql files index.html reads at boot.
//
// Reads used to be allowed anywhere under the user's home. Nothing in the app needs
// that: the only two read call sites are the boot migrations (app dir) and the
// FileMaker backfill's pasted CSV path, which belongs in a working folder or
// Downloads like every other file this app touches. A denied read logs one
// "[fs-guard] read denied (outside roots)" line with the offending path.
//
// One rule covers the sensitive cases: no path segment may begin with a dot. That
// excludes .ssh, .aws, .env, .config and .haus-workspace-cfg.json in a single check,
// and no music file or CSV lives in a dotfolder.
const FS_ROOT_KEYS = ['hausjup', 'staging', 'intake', 'finish']

function _configuredRoots() {
  const roots = []
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.haus-workspace-cfg.json'), 'utf8'))
    for (const k of FS_ROOT_KEYS) if (cfg[k]) roots.push(_resolveReal(cfg[k]))
  } catch {}
  for (const extra of (process.env.HAUS_FS_EXTRA_ROOTS || '').split(':')) {
    if (extra.trim()) roots.push(_resolveReal(extra.trim()))
  }
  return roots
}

function _resolveReal(p) {
  const abs = path.resolve(p)
  // Resolve symlinks so a link inside a root cannot point outside one. A path that
  // does not exist yet (a file about to be written) resolves via its parent.
  try { return fs.realpathSync(abs) } catch {}
  try { return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)) } catch {}
  return abs
}

function _under(real, roots) {
  return roots.some(r => real === r || real.startsWith(r + path.sep))
}

function _hasDotSegment(real) {
  return real.split(path.sep).some(seg => seg.startsWith('.') && seg !== '.' && seg !== '..')
}

function _guard(p, roots, kind) {
  if (typeof p !== 'string' || !p.trim()) return null
  const real = _resolveReal(p)
  if (_hasDotSegment(real)) { console.warn(`[fs-guard] ${kind} denied (dot segment): ${p}`); return null }
  if (!_under(real, roots))  { console.warn(`[fs-guard] ${kind} denied (outside roots): ${p}`); return null }
  return real
}

// Every root goes through _resolveReal, the same resolution the caller's path gets.
// A root left unresolved silently refuses everything under it whenever the path to
// it crosses a symlink — which on macOS is the normal case, not an edge case:
// os.tmpdir() reports /var/folders/... and /var is a symlink to /private/var, so a
// candidate resolves to /private/var/folders/... and matches no root at all. The
// same trap catches any working folder reached through a symlink.
//
// os.tmpdir() is also NOT /tmp on macOS — it is the per-user $TMPDIR under
// /var/folders. index.html's Excel IP export writes /tmp/gen_ip.py and
// /tmp/ip_data.json and then runs python3 over them, so /tmp has to be a root in
// its own right or that export silently fails: writeFile returns false, nothing
// checks it, and the shell.exec that follows runs a script that was never written.
function _tempRoots() {
  const roots = []
  for (const d of [os.tmpdir(), '/tmp']) {
    const r = _resolveReal(d)
    if (!roots.includes(r)) roots.push(r)
  }
  return roots
}
// ~/Downloads is a write root because the lot export defaults there
// (index.html: _exportFolder = home + '/Downloads').
function _writeRoots() {
  return _dedupe([..._configuredRoots(), ..._tempRoots(), _resolveReal(path.join(os.homedir(), 'Downloads'))])
}
// Reads add only the app directory, for the migration .sql files index.html
// reads at boot (index.html: sqlPath, derived from shell.appPath()).
function _readRoots() {
  return _dedupe([..._writeRoots(), _resolveReal(__dirname)])
}
function _dedupe(list) {
  return list.filter((v, i) => v && list.indexOf(v) === i)
}
function _safeRead(p) {
  return _guard(p, _readRoots(), 'read')
}
function _safeWrite(p) {
  return _guard(p, _writeRoots(), 'write')
}
const _DENIED = { ok: false, error: 'Path not allowed' }

// Print the active roots at startup. If a legitimate folder is missing from this
// list, /api/fs/* will refuse it and the reason will be one line in the log
// ("[fs-guard] ... denied") rather than a mystery. Add roots with HAUS_FS_EXTRA_ROOTS.
function _logFsRoots() {
  const cfg = _configuredRoots()
  console.log('[fs-guard] write roots:', _writeRoots().join('  |  '))
  console.log('[fs-guard] read  roots:', _readRoots().join('  |  '))
  if (!cfg.length) {
    console.warn('[fs-guard] ⚠ no working folders configured — /api/fs/* writes will be refused')
    console.warn('[fs-guard]   set them in Settings (admin), or via HAUS_FS_EXTRA_ROOTS')
  }
}

function _b2RequestRaw(opts) {
  return new Promise((resolve, reject) => {
    const { method, hostname, urlPath, headers, body, isBuffer, timeoutMs } = opts
    const bodyData = isBuffer ? body : (body ? JSON.stringify(body) : null)
    const hdrs = { ...headers }
    if (bodyData) hdrs['Content-Length'] = Buffer.byteLength(bodyData)
    const req = https.request({ hostname, path: urlPath, method, headers: hdrs, rejectUnauthorized: true,
      timeout: timeoutMs || 60000 }, res => {
      if (isBuffer) {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      } else {
        let data = ''
        res.on('data', c => data += c)
        res.on('end', () => {
          try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data) }) }
          catch { resolve({ status: res.statusCode, headers: res.headers, body: data }) }
        })
      }
    })
    req.on('timeout', () => {
      req.destroy(new Error(`B2 request timed out after ${timeoutMs || 60000}ms with no response -- ${method} ${hostname}${urlPath}`))
    })
    req.on('error', reject)
    if (bodyData) req.write(bodyData)
    req.end()
  })
}

// 2026-09-25: B2's account-authorization token expires after roughly 24
// hours (see the AP450/lot-migration notes -- this exact symptom already
// bit the lot uploader once: every B2 call starts returning 401 while the
// app keeps believing it is connected, because nothing previously checked
// whether the token was still valid, only whether one had ever been
// issued). Restarting the whole server was the only known fix, since that
// re-runs the boot-time authorize below. _b2Request now detects a 401 on an
// AUTHENTICATED call (never on the account-authorize call itself, which
// uses Basic auth, not the bearer-style b2Auth token -- checked via the
// header prefix) and transparently re-authorizes once via _b2Authorize(),
// retrying the original request with the fresh token before giving up.
// Every existing call site is unchanged -- they all still call
// _b2Request(opts) exactly as before; only the internals gained a retry.
async function _b2Request(opts) {
  const result = await _b2RequestRaw(opts)
  const isAuthedCall = opts.headers?.Authorization && !opts.headers.Authorization.startsWith('Basic ')
  if (result.status === 401 && isAuthedCall && !opts._retriedAfterReauth) {
    console.warn('[b2] got 401 on an authenticated call -- token likely expired (~24h TTL), re-authorizing...')
    const reauthed = await _b2Authorize()
    if (reauthed && b2Auth?.authorizationToken) {
      return _b2Request({ ...opts, headers: { ...opts.headers, Authorization: b2Auth.authorizationToken }, _retriedAfterReauth: true })
    }
    console.error('[b2] re-authorization failed -- returning the original 401')
  }
  return result
}

// Shared by the boot-time auto-connect below and the 401 auto-retry above --
// one place that knows how to get a fresh B2 account token.
async function _b2Authorize() {
  if (!process.env.B2_APP_KEY_ID || !process.env.B2_APP_KEY) {
    console.warn('[b2] cannot authorize -- B2_APP_KEY_ID/B2_APP_KEY not set in .env')
    return false
  }
  try {
    const creds = Buffer.from(`${process.env.B2_APP_KEY_ID}:${process.env.B2_APP_KEY}`).toString('base64')
    const result = await _b2RequestRaw({
      method: 'GET', hostname: 'api.backblazeb2.com',
      urlPath: '/b2api/v3/b2_authorize_account',
      headers: { 'Authorization': `Basic ${creds}` }
    })
    if (result.status === 200) {
      const b = result.body
      b2Auth = {
        accountId:           b.accountId,
        authorizationToken:  b.authorizationToken,
        apiUrl:              b.apiInfo?.storageApi?.apiUrl      || b.apiUrl,
        downloadUrl:         b.apiInfo?.storageApi?.downloadUrl || b.downloadUrl
      }
      return true
    }
    console.error('[b2] authorization failed:', result.body?.message || `HTTP ${result.status}`)
    return false
  } catch (e) {
    console.error('[b2] authorization error:', e.message)
    return false
  }
}

// 2026-10-01, Erik: the 401 auto-retry above only covers a LIVE token
// expiring (~24h TTL) mid-session. It does nothing if the boot-time
// authorize itself fails (previously a single attempt, no retry) or if
// b2Auth ends up null for any other reason -- in both cases B2 stayed
// disconnected indefinitely until a human noticed the status pill and
// clicked Connect by hand. This is a real gap: Erik hit it directly
// (reconnected manually, it dropped again before Intake even loaded).
// Two additions to close it:
//   1. Boot-time authorize retries with backoff instead of trying once.
//   2. A background watchdog re-authorizes automatically whenever it finds
//      b2Auth null, so a transient blip self-heals within one interval
//      instead of needing a human to notice and reconnect.
let _b2LastAuthorizedAt = null
let _b2LastError = null

async function _b2AuthorizeWithRetry(maxAttempts = 5, baseDelayMs = 1000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ok = await _b2Authorize()
    if (ok) {
      _b2LastAuthorizedAt = new Date().toISOString()
      _b2LastError = null
      return true
    }
    _b2LastError = `authorize attempt ${attempt}/${maxAttempts} failed`
    if (attempt < maxAttempts) {
      const delay = baseDelayMs * Math.pow(2, attempt - 1)
      console.warn(`[b2] authorize attempt ${attempt}/${maxAttempts} failed -- retrying in ${delay}ms`)
      await new Promise(r => setTimeout(r, delay))
    }
  }
  console.error(`[b2] authorize failed after ${maxAttempts} attempts -- background watchdog will keep retrying`)
  return false
}

const B2_WATCHDOG_INTERVAL_MS = 5 * 60 * 1000 // 5 minutes
setInterval(async () => {
  if (b2Auth) return // already connected -- the 401 retry in _b2Request handles mid-session expiry
  console.warn('[b2-watchdog] B2 not connected -- attempting re-authorize')
  const ok = await _b2Authorize()
  if (ok) {
    _b2LastAuthorizedAt = new Date().toISOString()
    _b2LastError = null
    console.log('[b2-watchdog] ✓ reconnected')
  } else {
    _b2LastError = 'watchdog re-authorize failed'
    console.error(`[b2-watchdog] ✗ still disconnected -- will retry again in ${B2_WATCHDOG_INTERVAL_MS / 1000}s`)
  }
}, B2_WATCHDOG_INTERVAL_MS)

// ─── Dropbox auth ───────────────────────────────────────────────────────────
// Dropbox stopped issuing long-lived access tokens in 2021. A token generated in
// the app console expires in ~4 HOURS, which is almost certainly why earlier
// recovery runs stopped part-way and looked like a mysterious download failure.
// Prefer app key + secret + refresh token (a refresh token does not expire) and
// mint a short-lived access token on demand, cached until a minute before it
// lapses. A long run therefore re-mints mid-flight instead of dying.
// Falls back to a static DROPBOX_OLD_TOKEN if that is all that is configured.
// TWO Dropbox accounts, confirmed 2026-09-04 by listing each root:
//   'archive'  — DROPBOX_*           — holds ONLY 1.–4. ARCHIVE_* and 5. DNU
//   'uploader' — DROPBOX_UPLOADER_*  — the working account, holds 2. COLLECTION UPLOADER
// They are separate Dropbox accounts with separate apps (the first app hit its
// user limit, so the second account has its own). Ask for the one you need.
const _dbxTok = { archive: { value: null, expires: 0 }, uploader: { value: null, expires: 0 } }
async function _dropboxToken(account = 'archive') {
  if (account !== 'archive' && account !== 'uploader') throw new Error(`unknown Dropbox account "${account}"`)
  const pfx = account === 'uploader' ? 'DROPBOX_UPLOADER_' : 'DROPBOX_'
  const appKey = process.env[pfx + 'APP_KEY']
  const appSecret = process.env[pfx + 'APP_SECRET']
  const refresh = process.env[pfx + 'REFRESH_TOKEN']
  const cache = _dbxTok[account]
  if (!appKey || !appSecret || !refresh) {
    if (account === 'archive' && process.env.DROPBOX_OLD_TOKEN) return process.env.DROPBOX_OLD_TOKEN
    throw new Error(`Dropbox "${account}" not configured — set ${pfx}APP_KEY, ${pfx}APP_SECRET and ${pfx}REFRESH_TOKEN in .env`)
  }
  if (cache.value && Date.now() < cache.expires) return cache.value
  const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }).toString()
  const r = await _b2Request({
    method: 'POST', hostname: 'api.dropboxapi.com', urlPath: '/oauth2/token',
    headers: {
      'Authorization': 'Basic ' + Buffer.from(`${appKey}:${appSecret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: Buffer.from(form), isBuffer: true
  })
  let parsed
  try { parsed = JSON.parse(r.body.toString()) } catch { parsed = {} }
  if (r.status !== 200 || !parsed.access_token) {
    throw new Error(`Dropbox "${account}" token refresh failed (HTTP ${r.status}): ${parsed.error_description || parsed.error || r.body.toString().slice(0, 200)}`)
  }
  cache.value = parsed.access_token
  cache.expires = Date.now() + ((parsed.expires_in || 14400) - 60) * 1000
  console.log(`[dropbox] minted ${account} access token, valid ~${Math.round((parsed.expires_in || 14400) / 60)} min`)
  return cache.value
}

function fmHttp(opts) {
  return new Promise((resolve, reject) => {
    const { method, host, urlPath, body, token, user, pass } = opts
    const bodyStr = body ? JSON.stringify(body) : ''
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) }
    if (token)     headers['Authorization'] = `Bearer ${token}`
    else if (user) headers['Authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
    const cleanHost = host.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const useHttps  = !host.startsWith('http://')
    const lib       = useHttps ? https : http
    const req = lib.request(
      { hostname: cleanHost.split(':')[0],
        port: cleanHost.includes(':') ? +cleanHost.split(':')[1] : (useHttps ? 443 : 80),
        path: urlPath, method, headers, rejectUnauthorized: false },
      res => {
        let data = ''
        res.on('data', c => data += c)
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }) }
          catch { resolve({ status: res.statusCode, body: data }) }
        })
      }
    )
    req.on('error', reject)
    if (bodyStr) req.write(bodyStr)
    req.end()
  })
}

// ─── State ────────────────────────────────────────────────────────────────
let pgPool    = null
let b2Auth    = null
const fmSessions = {}

// SECURITY 2026-09-09: this line held a live Neon password in source, and it is
// committed to the GitHub repo -- so BOTH the current and the previous password
// are in that history permanently. Rotate them, then keep the string in .env.
// No fallback on purpose: a missing DATABASE_URL should fail loudly, not
// silently connect somewhere with a credential nobody can rotate.
const DEFAULT_NEON = process.env.DATABASE_URL || null

// ─── Server-side migrations ────────────────────────────────────────────────
async function runServerMigrations(pool) {
  // haus_users: must exist before any login attempt
  await pool.query(`
    CREATE TABLE IF NOT EXISTS haus_users (
      user_id       SERIAL PRIMARY KEY,
      username      TEXT UNIQUE NOT NULL,
      display_name  TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at    TIMESTAMPTZ DEFAULT now()
    )
  `)
  await pool.query(`ALTER TABLE haus_users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user'`)
  await pool.query(`ALTER TABLE haus_users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false`)
  // Seed accounts get a random password nobody knows, flagged must_change_password.
  // The old seed used sha256('haus-workspace:haus2024') with the plaintext spelled out
  // in the comment, in a public repo — so anyone could sign in as erik or kyle.
  // Anyone still on that hash is force-reset here.
  const LEAKED_DEFAULT = 'b306649bab59e11eea165a339f03855f9a1d9290364f0187f49294a3555a5f5b'
  for (const [username, display, role] of [['erik', 'Erik', 'admin'], ['kyle', 'Kyle', 'admin']]) {
    await pool.query(
      `INSERT INTO haus_users (username, display_name, password_hash, role, must_change_password)
       VALUES ($1, $2, $3, $4, true) ON CONFLICT (username) DO NOTHING`,
      [username, display, _hashPassword(crypto.randomBytes(24).toString('hex')), role]
    )
  }
  const reset = await pool.query(
    `UPDATE haus_users SET password_hash=$1, must_change_password=true
      WHERE password_hash=$2 RETURNING username`,
    [_hashPassword(crypto.randomBytes(24).toString('hex')), LEAKED_DEFAULT]
  )
  if (reset.rowCount) {
    console.warn(`⚠ reset ${reset.rowCount} account(s) still using the published default password: ${reset.rows.map(r => r.username).join(', ')}`)
    console.warn('  Set a new one with: node scripts/set-password.js <username>')
  }
  console.log('✅ haus_users ready')

  // staged_files: pre-scraped metadata for files waiting in the staging folder
  await pool.query(`
    CREATE TABLE IF NOT EXISTS staged_files (
      id            SERIAL PRIMARY KEY,
      filename      TEXT NOT NULL,
      filepath      TEXT NOT NULL UNIQUE,
      title         TEXT,
      composer_id   TEXT,
      version       TEXT,
      key           TEXT,
      bpm           NUMERIC(6,2),
      duration_sec  NUMERIC(8,3),
      album         TEXT,
      artist        TEXT,
      genre         TEXT,
      year          INTEGER,
      raw_tags      JSONB,
      arrived_at    TIMESTAMPTZ DEFAULT NOW(),
      status        TEXT NOT NULL DEFAULT 'pending'
    )
  `)
  console.log('✅ staged_files ready')

  // Multi-intake: who is working on a staged drop, so two people can't import
  // the same folder at once (status 'processing' = claimed).
  await pool.query(`ALTER TABLE staged_files ADD COLUMN IF NOT EXISTS claimed_by TEXT`)
  await pool.query(`ALTER TABLE staged_files ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`)
  // Per-user intake drafts (previously one shared in-memory object).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS intake_drafts (
      username    TEXT NOT NULL,
      draft_key   TEXT NOT NULL,
      payload     JSONB NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (username, draft_key)
    )
  `)

  // ksl had no constraints at all, so the INSERT ... ON CONFLICT (ksl_name) in
  // addIntakeTagNew failed every time -- new KSL tags appeared in the dropdown
  // for the session and were never persisted. rmo already had UNIQUE(rmo_name),
  // which is why that half worked. Applied by hand 2026-09-03 (2840 rows, no
  // duplicates); guarded here so a fresh database gets it too.
  try {
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'ksl'::regclass AND conname = 'ksl_ksl_name_key'
        ) THEN
          ALTER TABLE ksl ADD CONSTRAINT ksl_ksl_name_key UNIQUE (ksl_name);
        END IF;
      END $$;
    `)
    console.log('✅ ksl unique constraint ready')
  } catch (e) { console.warn('[schema] ksl unique constraint:', e.message) }

  // ── Client Portal: producers (reuses the existing `clients` table imported
  // from FileMaker — CL074 AETN Networks, etc. — rather than a parallel
  // table), portal login, briefs/pitches/licenses/messages/playlists. All
  // scoped by clients.id via client_id, guarded IF NOT EXISTS so this is safe
  // to run against whatever the real `clients` table already looks like.
  try {
    await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS portal_enabled BOOLEAN NOT NULL DEFAULT false`)

    await pool.query(`
      CREATE TABLE IF NOT EXISTS portal_users (
        portal_user_id        SERIAL PRIMARY KEY,
        client_id              INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        email                   TEXT UNIQUE NOT NULL,
        display_name            TEXT NOT NULL,
        password_hash           TEXT NOT NULL,
        must_change_password    BOOLEAN NOT NULL DEFAULT true,
        created_at               TIMESTAMPTZ DEFAULT now()
      )
    `)

    // Writer/composer portal (producer.html) -- same shape as portal_users above,
    // scoped by composer_id instead of client_id. composer_id is the existing
    // "R13"/"R48"-style id in the composers table (teams.composer_full_id points
    // at the same id), which is what already identifies a composer everywhere
    // else in this app. producer.html's login was a fake dropdown with no
    // password and no server check at all -- this table is what makes it real.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS writer_portal_users (
        writer_portal_user_id  SERIAL PRIMARY KEY,
        composer_id             VARCHAR(10) NOT NULL REFERENCES composers(composer_id) ON DELETE CASCADE,
        email                   TEXT UNIQUE NOT NULL,
        display_name            TEXT NOT NULL,
        password_hash           TEXT NOT NULL,
        must_change_password    BOOLEAN NOT NULL DEFAULT true,
        created_at               TIMESTAMPTZ DEFAULT now()
      )
    `)

    // Real assignments: "assignments are given to composers by us, which are
    // given to us by the producer of the show" (Kyle, 2026-10-07) -- a client
    // brief (briefs, already real) turns into one or more assignments, each
    // handed to one composer. This is what both index.html's Assignments tab
    // (previously `let ASSIGNMENTS = [...]`, a hardcoded array -- never a real
    // table) and the writer portal's /api/writer-portal/my-assignments below
    // now read and write, instead of two separate pieces of mock data.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS assignments (
        assignment_id   SERIAL PRIMARY KEY,
        brief_id        INTEGER REFERENCES briefs(brief_id) ON DELETE SET NULL,
        composer_id     VARCHAR(10) NOT NULL REFERENCES composers(composer_id) ON DELETE CASCADE,
        title           TEXT NOT NULL,
        type            TEXT,
        track           TEXT,
        brief_text      TEXT,
        priority        TEXT NOT NULL DEFAULT 'Normal'
                          CHECK (priority IN ('Normal', 'High', 'Urgent')),
        status          TEXT NOT NULL DEFAULT 'Pending'
                          CHECK (status IN ('Pending', 'In Progress', 'Needs Review', 'Delivered')),
        due_date        DATE,
        notes           TEXT,
        created_by      INTEGER REFERENCES haus_users(user_id) ON DELETE SET NULL,
        created_at      TIMESTAMPTZ DEFAULT now(),
        updated_at      TIMESTAMPTZ DEFAULT now()
      )
    `)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_assignments_composer ON assignments(composer_id)`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_assignments_status ON assignments(status)`)

    // Source files (what the composer was given) and deliverables (what they
    // sent back), both listed in the UI but not actually populated anywhere
    // yet -- the table exists so that can be wired in without another
    // migration, but no upload/attach flow is built in this pass.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS assignment_files (
        id              SERIAL PRIMARY KEY,
        assignment_id   INTEGER NOT NULL REFERENCES assignments(assignment_id) ON DELETE CASCADE,
        kind            TEXT NOT NULL CHECK (kind IN ('source', 'deliverable')),
        filename        TEXT NOT NULL,
        added_at        TIMESTAMPTZ DEFAULT now()
      )
    `)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_assignment_files_assignment ON assignment_files(assignment_id)`)

    // In-app notifications for the writer/composer portal. No email/Slack
    // sending capability exists anywhere in this app yet (confirmed: no smtp/
    // nodemailer/slack-webhook code anywhere in api.js) -- this is the real,
    // buildable-today piece: a composer sees new-assignment notices when they
    // log in. Email/Slack delivery is a separate follow-up that needs a
    // sending method and credentials decided first, same open item as the
    // long-standing "Kyle notification" feature in engineering_notes.md.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS writer_notifications (
        notification_id  SERIAL PRIMARY KEY,
        composer_id       VARCHAR(10) NOT NULL REFERENCES composers(composer_id) ON DELETE CASCADE,
        assignment_id     INTEGER REFERENCES assignments(assignment_id) ON DELETE CASCADE,
        type              TEXT NOT NULL DEFAULT 'new_assignment',
        message           TEXT NOT NULL,
        read_at           TIMESTAMPTZ,
        created_at        TIMESTAMPTZ DEFAULT now()
      )
    `)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_writer_notifications_composer ON writer_notifications(composer_id, read_at)`)

    await pool.query(`
      CREATE TABLE IF NOT EXISTS briefs (
        brief_id      SERIAL PRIMARY KEY,
        client_id     INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        title         TEXT NOT NULL,
        description   TEXT,
        mood_tags     TEXT[] NOT NULL DEFAULT '{}',
        budget_type   TEXT,
        due_date      DATE,
        status        TEXT NOT NULL DEFAULT 'draft',
        created_by    INTEGER REFERENCES portal_users(portal_user_id) ON DELETE SET NULL,
        created_at    TIMESTAMPTZ DEFAULT now(),
        updated_at    TIMESTAMPTZ DEFAULT now()
      )
    `)

    await pool.query(`
      CREATE TABLE IF NOT EXISTS pitches (
        pitch_id      SERIAL PRIMARY KEY,
        client_id     INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        brief_id      INTEGER REFERENCES briefs(brief_id) ON DELETE SET NULL,
        sku_root      VARCHAR NOT NULL REFERENCES titles(sku_root) ON DELETE CASCADE,
        rep_note      TEXT,
        status        TEXT NOT NULL DEFAULT 'pending',
        responded_at  TIMESTAMPTZ,
        created_at    TIMESTAMPTZ DEFAULT now(),
        UNIQUE (client_id, sku_root, brief_id)
      )
    `)

    await pool.query(`
      CREATE TABLE IF NOT EXISTS licenses (
        license_id     SERIAL PRIMARY KEY,
        client_id      INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        sku_root       VARCHAR NOT NULL REFERENCES titles(sku_root) ON DELETE CASCADE,
        brief_id       INTEGER REFERENCES briefs(brief_id) ON DELETE SET NULL,
        license_type   TEXT NOT NULL DEFAULT 'Sync+Master',
        formats        TEXT[] NOT NULL DEFAULT '{WAV,MP3}',
        expires_at     DATE,
        created_at     TIMESTAMPTZ DEFAULT now()
      )
    `)

    await pool.query(`
      CREATE TABLE IF NOT EXISTS portal_messages (
        message_id     SERIAL PRIMARY KEY,
        client_id      INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        sender_type    TEXT NOT NULL CHECK (sender_type IN ('portal_user','haus_rep')),
        sender_id      INTEGER,
        sender_name    TEXT NOT NULL,
        body           TEXT NOT NULL,
        read_at        TIMESTAMPTZ,
        created_at     TIMESTAMPTZ DEFAULT now()
      )
    `)

    await pool.query(`
      CREATE TABLE IF NOT EXISTS portal_playlists (
        playlist_id    SERIAL PRIMARY KEY,
        client_id      INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        name           TEXT NOT NULL,
        share_token    TEXT UNIQUE,
        created_by     TEXT,
        created_at     TIMESTAMPTZ DEFAULT now()
      )
    `)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS portal_playlist_tracks (
        playlist_id  INTEGER NOT NULL REFERENCES portal_playlists(playlist_id) ON DELETE CASCADE,
        sku_root     VARCHAR NOT NULL REFERENCES titles(sku_root) ON DELETE CASCADE,
        sort_order   INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (playlist_id, sku_root)
      )
    `)

    await pool.query(`CREATE INDEX IF NOT EXISTS idx_briefs_client ON briefs(client_id)`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pitches_client ON pitches(client_id)`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_licenses_client ON licenses(client_id)`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_client ON portal_messages(client_id)`)
    console.log('✅ client portal tables ready')
  } catch (e) { console.warn('[schema] client portal tables:', e.message) }

  // ─── Cue sheet verification (added 2026-10, separate track from EBR) ─────
  // Cue sheets arrive from production companies and PROs (SESAC/ASCAP/etc),
  // listing which songs aired on a given episode. This reconciles those cues
  // against our own titles/team_writers catalog and lets splits get verified
  // -- it does NOT feed the EBR registration/export pipeline.
  try {
    // episodes is the normalized home for program/episode/episode_num/air_date --
    // multiple cue sheets (a PRO's own export, the production company's, our
    // internal log) can all describe the SAME episode, so they're grouped here
    // rather than each cue_sheets row carrying its own disconnected copy of
    // this info (the earlier flat design this replaces).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS episodes (
        id              SERIAL PRIMARY KEY,
        program         TEXT,
        episode_title   TEXT,
        episode_num     TEXT NOT NULL,
        air_date        TEXT,
        UNIQUE(program, episode_num)
      )
    `)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cue_sheets (
        id              SERIAL PRIMARY KEY,
        episode_id      INTEGER REFERENCES episodes(id) ON DELETE SET NULL,
        source_filename TEXT NOT NULL,
        format          TEXT NOT NULL,
        cue_sheet_ref   TEXT,
        imported_by     TEXT,
        imported_at     TIMESTAMPTZ DEFAULT now()
      )
    `)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cue_sheet_cues (
        id                  SERIAL PRIMARY KEY,
        cue_sheet_id        INTEGER NOT NULL REFERENCES cue_sheets(id) ON DELETE CASCADE,
        seq                 TEXT,
        title_raw           TEXT NOT NULL,
        title_normalized    TEXT,
        usage_type          TEXT,
        duration            TEXT,
        is_haus_cue         BOOLEAN NOT NULL DEFAULT false,
        classify_reason     TEXT,
        classify_confidence TEXT,
        match_status        TEXT NOT NULL DEFAULT 'unmatched',
        matched_sku_root    VARCHAR REFERENCES titles(sku_root) ON DELETE SET NULL,
        match_confidence    TEXT,
        confirmed_by        TEXT,
        confirmed_at        TIMESTAMPTZ
      )
    `)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cue_sheet_cue_parties (
        id        SERIAL PRIMARY KEY,
        cue_id    INTEGER NOT NULL REFERENCES cue_sheet_cues(id) ON DELETE CASCADE,
        name      TEXT,
        role      TEXT,
        pro       TEXT,
        split_pct NUMERIC
      )
    `)
    // `source` (added 2026-11-18, Erik: "if the original cue sheets writer is
    // blank i want to fill it in with our data to complete the record") --
    // NULL means this row came from actually parsing the filed cue sheet (the
    // normal case, untouched). 'catalog_backfill' means HAUS added it after
    // the fact from team_writers because the filed document left that writer
    // off entirely -- kept distinct so this table still answers "what did the
    // filed cue sheet actually say" for anyone checking later (compliance/
    // audit), not just "what do we believe today". ALTER is a no-op once applied.
    await pool.query(`ALTER TABLE cue_sheet_cue_parties ADD COLUMN IF NOT EXISTS source TEXT`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cue_sheets_episode ON cue_sheets(episode_id)`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cue_sheet_cues_sheet ON cue_sheet_cues(cue_sheet_id)`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cue_sheet_cues_sku ON cue_sheet_cues(matched_sku_root)`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cue_sheet_cue_parties_cue ON cue_sheet_cue_parties(cue_id)`)
    // Writer-name aliases (added 2026-11-17, Erik: "Steve Mayone = Stephen
    // Mayone") -- display-only. splitsMismatch() in index.html compares a
    // cue sheet's reported writer names against team_writers by exact
    // normalized string match, so a nickname/spelling variant shows as a
    // false "not on file" warning. This table lets that comparison resolve
    // known variants first. Deliberately NOT wired into any actual
    // title/SKU matching or payment logic -- both cue sheets and royalty
    // statements match by TITLE, never by writer name, so this has zero
    // effect on anything financial. Managed via scripts/add-writer-alias.js,
    // same "quick admin script, no UI" posture as create-user.js.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS writer_aliases (
        id             SERIAL PRIMARY KEY,
        alias          TEXT NOT NULL UNIQUE,  -- normalized (trim + collapsed whitespace + lowercase) variant name
        canonical_name TEXT NOT NULL,         -- normalized real name, as it appears (after the same normalization) in team_writers.writer_name
        created_at     TIMESTAMPTZ DEFAULT now()
      )
    `)
    // "Flag" button (added 2026-11-17, Erik: "we also need a flag button if
    // something is truly not right") -- for a writer-splits mismatch that
    // ISN'T a naming variant (an alias wouldn't be appropriate), so it can be
    // marked for follow-up instead of just sitting there unreviewed forever.
    // One row per (cue, name) flagged. Resolved by deleting the row (see
    // DELETE /api/cue-sheets/flags/:id) once someone's dealt with it.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cue_writer_flags (
        id            SERIAL PRIMARY KEY,
        cue_id        INTEGER NOT NULL REFERENCES cue_sheet_cues(id) ON DELETE CASCADE,
        mismatch_name TEXT,   -- the reported/on-file name that was flagged, as-is (not normalized -- shown verbatim in the review list). NULL means a whole-cue flag (see below), not tied to one writer name.
        note          TEXT,
        flagged_by    TEXT,
        flagged_at    TIMESTAMPTZ DEFAULT now()
      )
    `)
    // mismatch_name was NOT NULL when this table first shipped earlier
    // tonight (2026-11-17); loosened the same day, before any real flag row
    // existed, to also support a whole-cue flag with no specific writer name
    // attached (Erik: "there are some songs that are registered wrong in the
    // collection but we have to keep the split because it aired" -- a
    // registration-is-known-wrong-but-can't-touch-it note that isn't about
    // any one writer). ALTER is a no-op once applied; harmless to repeat.
    await pool.query(`ALTER TABLE cue_writer_flags ALTER COLUMN mismatch_name DROP NOT NULL`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cue_writer_flags_cue ON cue_writer_flags(cue_id)`)
    console.log('✅ cue sheet verification tables ready')
  } catch (e) { console.warn('[schema] cue sheet tables:', e.message) }

  // --- Shows (normalized show registry, added 2026-11-17) -----------------
  // episodes.program is free text with no normalization anywhere (see
  // shows.js for the full reasoning) -- this table gives a show a stable
  // identity independent of exactly how any one cue sheet happened to spell
  // its program name, and somewhere to hang show-level metadata
  // (network/producer/status) that doesn't belong on every episode row.
  // Its own try/catch, deliberately separate from the block above.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS shows (
        id          SERIAL PRIMARY KEY,
        name        TEXT NOT NULL,          -- canonical display name -- defaults to
                                             -- whatever program text first created this
                                             -- show; renaming it does NOT change
                                             -- matching, see show_aliases
        network     TEXT,
        producer    TEXT,
        status      TEXT,                   -- free text ('active'/'ended'/etc) -- no
                                             -- enum, deliberately: this is brand new and
                                             -- the real-world values aren't known yet
        notes       TEXT,
        created_at  TIMESTAMPTZ DEFAULT now()
      )
    `)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS show_aliases (
        id       SERIAL PRIMARY KEY,
        show_id  INTEGER NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
        -- the NORMALIZED (trim + collapse whitespace + uppercase) raw
        -- program string this alias matches -- see shows.js's
        -- normalizeShowAlias(). UNIQUE so two shows can never silently
        -- claim the same normalized text.
        alias    TEXT NOT NULL UNIQUE
      )
    `)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_show_aliases_show ON show_aliases(show_id)`)
    // Added 2026-11-18 -- see shows.js's extractLeadingShowCode() comment
    // for the real-data finding that motivated this (every episode on file
    // had program = NULL; the show identity was crammed into episode_num
    // instead, e.g. "AP8 8199 ..."). A small human-maintained map from a
    // leading code to a real show name, filled in via the Cue Sheets import
    // UI the first time an unrecognized code shows up (see
    // POST /api/show-codes and POST /api/episodes/:id/resolve-show below).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS show_codes (
        code       TEXT PRIMARY KEY,   -- normalized (trim + uppercase), e.g. 'AP8'
        show_name  TEXT NOT NULL,      -- resolved through resolveShowId() same as any other show name
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `)
    console.log('✅ shows tables ready')
  } catch (e) { console.warn('[schema] shows tables:', e.message) }

  try {
    // Nullable, additive, ON DELETE SET NULL -- losing a show must never
    // cascade into deleting episodes/cue_sheets/royalty-matched data.
    // episodes.program is left completely alone (still the as-reported raw
    // text); show_id is a parallel, resolved link, not a replacement.
    await pool.query(`ALTER TABLE episodes ADD COLUMN IF NOT EXISTS show_id INTEGER REFERENCES shows(id) ON DELETE SET NULL`)
    console.log('✅ episodes.show_id ready')
  } catch (e) { console.warn('[schema] episodes.show_id:', e.message) }

  // ─── Royalty tracker/importer (added 2026-10) ───────────────────────────
  // Ingests actual PAYMENT data -- PRO royalty statements (BMI/SESAC/ASCAP/
  // SOCAN, domestic and foreign/reciprocal) -- and reconciles dollars
  // received against titles/writers on file. Distinct from EBR export (sends
  // registration data OUT) and cue sheet verification (reconciles aired vs
  // catalog, no money). Own try/catch, same reasoning as cue sheets above.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS royalty_statements (
        id              SERIAL PRIMARY KEY,
        source          TEXT NOT NULL,        -- 'BMI' | 'SESAC' | 'ASCAP' | 'SOCAN'
        format          TEXT NOT NULL,        -- sniffFormat tag: BMI | SESAC | ASCAP_DOM | ASCAP_FOR | SOCAN
        period          TEXT,                 -- e.g. '2024Q3' -- payment/distribution period, not earnings period
        source_filename TEXT NOT NULL,
        statement_total NUMERIC(14,2),        -- the statement's own reported total, for a sanity check
        imported_by     TEXT,
        imported_at     TIMESTAMPTZ DEFAULT now()
      )
    `)
    // 2026-11-11: soft-delete + B2 archive columns, added via ALTER rather than
    // in the CREATE above since this table already exists in production --
    // same ADD COLUMN IF NOT EXISTS pattern used everywhere else in this file
    // for a live-schema change (e.g. haus_users.role, clients.portal_enabled).
    await pool.query(`ALTER TABLE royalty_statements ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`)
    await pool.query(`ALTER TABLE royalty_statements ADD COLUMN IF NOT EXISTS deleted_by TEXT`)
    await pool.query(`ALTER TABLE royalty_statements ADD COLUMN IF NOT EXISTS b2_key TEXT`)
    // 2026-11-11: remembers a human-built column mapping for a statement
    // format sniffFormat() doesn't recognize, keyed by the exact header-row
    // text (header_signature, a sha256 of the uppercased/trimmed header
    // fields -- exact match only, never fuzzy, same "no guessing" posture as
    // the rest of this importer). Once one file of a new/drifted format has
    // been mapped through the UI, every later file with the IDENTICAL header
    // is parsed automatically from this row -- no further human step, and no
    // app/code update, which was the whole point (Erik's own ask: "I don't
    // want to have to update the app every time"). See
    // resolveRoyaltyStatementParse()/royaltyHeaderSignature() below and
    // royalty-import.js's parseWithManualMapping()/readRawRowsPreview().
    await pool.query(`
      CREATE TABLE IF NOT EXISTS royalty_format_templates (
        id                SERIAL PRIMARY KEY,
        header_signature  TEXT NOT NULL UNIQUE,
        source            TEXT NOT NULL,          -- 'BMI' | 'SESAC' | 'ASCAP' | 'SOCAN' | 'OTHER', as chosen when mapped
        label             TEXT,                    -- optional human-friendly name
        header_row_index  INTEGER NOT NULL DEFAULT 0,
        column_map        JSONB NOT NULL,           -- { title, amount, payeeName?, ... } -- values are HEADER NAMES
        period_config     JSONB NOT NULL DEFAULT '{"mode":"manual"}',
        created_by        TEXT,
        created_at        TIMESTAMPTZ DEFAULT now()
      )
    `)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS royalty_statement_lines (
        id                SERIAL PRIMARY KEY,
        statement_id      INTEGER NOT NULL REFERENCES royalty_statements(id) ON DELETE CASCADE,
        title_raw         TEXT NOT NULL,
        title_normalized  TEXT,
        payee_name        TEXT,               -- writer or publisher name AS REPORTED on the statement
        payee_role        TEXT,               -- 'writer' | 'publisher' | NULL (only BMI reports this reliably --
                                               -- see royalty-import.js's parseBMI comment. NEVER compare a mixed
                                               -- bag of writer+publisher rows against team_writers -- the exact
                                               -- bug splitsMismatch() had on cue sheets, worse here since it's money)
        amount            NUMERIC(14,2) NOT NULL,
        usage_type        TEXT,
        country            TEXT,
        work_id           TEXT,
        show_name         TEXT,         -- display-only context for resolving an
        episode_name      TEXT,         -- unmatched/ambiguous line -- never used for matching itself
        bonus_amount      NUMERIC(14,2), -- BMI hit-bonus/foreign-society-adjustment columns, captured
                                          -- SEPARATELY, never folded into the amount column -- every real
                                          -- BMI row seen so far is 0.00, so whether it's additive-on-top-of
                                          -- or already-included-in amount has never been observable.
                                          -- Verify before ever adding this into a reconciled total.
        match_status      TEXT NOT NULL DEFAULT 'unmatched',
        matched_sku_root  VARCHAR REFERENCES titles(sku_root) ON DELETE SET NULL,
        confirmed_by      TEXT,
        confirmed_at      TIMESTAMPTZ
      )
    `)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_royalty_lines_statement ON royalty_statement_lines(statement_id)`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_royalty_lines_sku ON royalty_statement_lines(matched_sku_root)`)
    console.log('✅ royalty tracker tables ready')
  } catch (e) { console.warn('[schema] royalty tracker tables:', e.message) }

  // 2026-11-18: real link from a royalty line to the specific episode it
  // aired in, resolved from the line's own show_name/episode_name text via
  // royalty-episode-match.js -- see that module for the full matching
  // design. Nullable, additive, ON DELETE SET NULL: losing an episode must
  // never touch the underlying title match/confirmed $ total, which is
  // computed independently of this column. Own try/catch, must run after
  // both `episodes` and `royalty_statement_lines` exist (guaranteed by
  // position -- this runs right after the block that creates the latter).
  try {
    await pool.query(`ALTER TABLE royalty_statement_lines ADD COLUMN IF NOT EXISTS matched_episode_id INTEGER REFERENCES episodes(id) ON DELETE SET NULL`)
    console.log('✅ royalty_statement_lines.matched_episode_id ready')
  } catch (e) { console.warn('[schema] royalty_statement_lines.matched_episode_id:', e.message) }

  // ─── Episode reference import (added 2026-10) ─────────────────────────
  // Kyle's own maintained cross-show episode master list (title/show
  // code/air date), imported so an unresolved royalty line's show/episode
  // name can be matched against it and SUGGESTED to a human -- never
  // auto-linked to a royalty line or to the separate cue-sheet `episodes`
  // table, which uses its own (program, episode_num) key with no verified
  // join to this file (see royalty-import.js header comment). One row per
  // title/show-code pair; a whole re-import replaces the prior one under
  // the same source_filename rather than accumulating duplicates.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS episode_reference_imports (
        id              SERIAL PRIMARY KEY,
        source_filename TEXT NOT NULL,
        row_count       INTEGER,
        imported_by     TEXT,
        imported_at     TIMESTAMPTZ DEFAULT now()
      )
    `)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS episode_reference (
        id                SERIAL PRIMARY KEY,
        import_id         INTEGER NOT NULL REFERENCES episode_reference_imports(id) ON DELETE CASCADE,
        show_code         TEXT,
        title_raw         TEXT NOT NULL,
        title_normalized  TEXT NOT NULL,
        air_date          DATE,
        month             SMALLINT,
        season            TEXT,
        year              SMALLINT
      )
    `)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_episode_reference_title ON episode_reference(title_normalized)`)
    console.log('✅ episode reference tables ready')
  } catch (e) { console.warn('[schema] episode reference tables:', e.message) }

  // Login brute-force throttling (see _throttleStatus/_throttleFail/_throttleClear
  // above) -- one row per (scope, throttle_key), where throttle_key is either
  // "acct:<email-or-username>" or "ip:<address>". No foreign keys: scope spans
  // three separate login tables (haus_users/portal_users/writer_portal_users)
  // plus raw IPs, so there's nothing single table to reference.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS login_throttle (
        scope           TEXT NOT NULL,
        throttle_key    TEXT NOT NULL,
        fail_count      INTEGER NOT NULL DEFAULT 0,
        last_failed_at  TIMESTAMPTZ,
        locked_until    TIMESTAMPTZ,
        PRIMARY KEY (scope, throttle_key)
      )
    `)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_login_throttle_locked ON login_throttle(locked_until)`)
    console.log('✅ login throttle table ready')
  } catch (e) { console.warn('[schema] login throttle table:', e.message) }

  // Self-service "forgot password" requests for the client portal and composer
  // portal only (NOT haus_users -- the desktop Electron app's own login in
  // main.js is still on the old unsalted-sha256 scheme and a scrypt-format
  // password from this flow would break it; fixing that is a separate piece
  // of work). A request never emails anyone -- there's no email-sending
  // capability anywhere in this app -- an admin reviews it in the Workspace
  // and approves/denies by hand, which is what generates the real token.
  // token_hash is only ever set at approval time, and only the plaintext
  // token (never stored) is handed to the admin once, in the approve
  // response -- a DB read alone can never recover a usable reset link.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS password_reset_requests (
        id               SERIAL PRIMARY KEY,
        scope            TEXT NOT NULL CHECK (scope IN ('portal', 'writer')),
        identifier       TEXT NOT NULL,
        status           TEXT NOT NULL DEFAULT 'pending'
                           CHECK (status IN ('pending', 'approved', 'used', 'denied')),
        requested_ip     TEXT,
        requested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        token_hash       TEXT,
        token_expires_at TIMESTAMPTZ,
        approved_at      TIMESTAMPTZ,
        approved_by      INTEGER REFERENCES haus_users(user_id) ON DELETE SET NULL,
        used_at          TIMESTAMPTZ
      )
    `)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_reset_requests_status ON password_reset_requests(status, requested_at)`)
    console.log('✅ password reset request table ready')
  } catch (e) { console.warn('[schema] password reset request table:', e.message) }
}

// ─── Neon connection ───────────────────────────────────────────────────────
// Neon serverless computes may sleep after ~5 min of inactivity (30-60s cold start).
// We don't ping proactively — next query wakes compute if needed.

_logFsRoots()

// Auto-connect to Neon on startup — tries saved config first, falls back to default
;(async () => {
  try {
    // DATABASE_URL wins over the saved config file. The other way round, a stale
    // pgConn left in ~/.haus-workspace-cfg.json would keep the app pointed at a
    // rotated-away credential and it would look broken for no visible reason.
    let connStr = DEFAULT_NEON
    if (!connStr) {
      const cfgPath = path.join(os.homedir(), '.haus-workspace-cfg.json')
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
        if (cfg.pgConn) connStr = cfg.pgConn
      }
    }
    if (!connStr) {
      console.error('FATAL: no database connection string. Set DATABASE_URL in .env')
      console.error('(or the Vercel project env vars). Nothing works without it.')
      process.exit(1)
    }

    // Retry logic for initial connection (Neon can reset on cold start)
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        pgPool = new Pool({
          connectionString: connStr,
          ssl: { rejectUnauthorized: false },
          keepAlive: true,
          connectionTimeoutMillis: 30000,
          idleTimeoutMillis: 0,
          socket: { timeout: 30000 },
          // Added 2026-09-17: without these, a query that never gets a reply
          // (confirmed live -- see engineering_notes.md) holds its pooled
          // connection forever, with no error and no retry ever triggered.
          // statement_timeout cancels the query server-side in Postgres;
          // query_timeout is node-postgres's own client-side backstop.
          statement_timeout: 20000,
          query_timeout: 25000
        })
        pgPool.on('error', (err, client) => {
          console.error('[pool] error:', err.message)
        })
        pgPool.on('connect', () => {
          console.log('[pool] client connected')
        })
        pgPool.on('remove', () => {
          console.log('[pool] client removed')
        })
        // Diagnostic added 2026-09-17 while investigating upload-lot dry-run
        // hangs on INTAKE LOT_251202_SNAPPED 48. Logs pool saturation every
        // 60s so a future hang can be checked against real pool state at the
        // time it happened, rather than inferred after the fact. Reads the
        // pool's own counters directly (no query), so this keeps logging
        // even if the pool itself is fully checked out -- that's the point.
        setInterval(() => {
          console.log(`[pool] stats total=${pgPool.totalCount} idle=${pgPool.idleCount} waiting=${pgPool.waitingCount}`)
        }, 60000).unref()
        await _pgRetry('SELECT 1', [], 'startup health check')
        console.log('✅ PostgreSQL connected')
        await runServerMigrations(pgPool)
        await loadFolderTags()   // must precede the watcher — parseFolderDrop reads FOLDER_TAGS
        startStagingWatcher(pgPool).catch(e => console.warn('Watcher start failed:', e.message))
        break  // Success, exit retry loop
      } catch (e) {
        console.log(`⚠ PG auto-connect attempt ${attempt}/3 failed:`, e.message)
        if (pgPool) {
          pgPool.end().catch(() => {})
          pgPool = null
        }
        if (attempt < 3) {
          const delay = 2000 * attempt  // 2s, 4s, 6s
          console.log(`  Retrying in ${delay}ms…`)
          await new Promise(resolve => setTimeout(resolve, delay))
        }
      }
    }
    if (!pgPool) {
      console.log('⚠ Could not connect to database. Use manual /api/pg/connect to retry.')
    }
  } catch (e) {
    console.error('💥 Startup auto-connect error:', e.message)
  }
})()

// ─── Auth routes ──────────────────────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const ip = req.ip || 'unknown'
  const acctKey = `acct:${String(username || '').toLowerCase()}`
  const ipKey = `ip:${ip}`
  try {
    const acctThrottle = await _throttleStatus('haus', acctKey)
    const ipThrottle = await _throttleStatus('haus', ipKey)
    if (acctThrottle.locked || ipThrottle.locked) {
      const retryAfterSec = Math.max(acctThrottle.retryAfterSec || 0, ipThrottle.retryAfterSec || 0)
      return res.status(429).json({ ok: false, error: `Too many failed attempts. Try again in ${Math.ceil(retryAfterSec / 60)} minute(s).` })
    }
    // Fetch by username, then verify — the old query compared the hash in SQL, which
    // cannot work once each row has its own salt. Wrapped in _pgRetry: Neon drops
    // idle clients and a login attempt during that window should retry, not fail.
    const result = await _pgRetry(
      `SELECT user_id, username, display_name, password_hash, role, must_change_password
         FROM haus_users WHERE LOWER(username)=LOWER($1)`,
      [username],
      'auth/login'
    )
    const row = result.rows[0]
    if (!row) {
      _verifyPassword(password || '', _DUMMY_HASH) // burn equivalent time to a real check
      await _throttleFail('haus', acctKey, ACCOUNT_LOCK_THRESHOLD, ACCOUNT_LOCK_SEC)
      await _throttleFail('haus', ipKey, IP_LOCK_THRESHOLD, IP_LOCK_SEC)
      return res.json({ ok: false, error: 'Invalid username or password' })
    }
    const { ok, needsUpgrade } = _verifyPassword(password || '', row.password_hash)
    if (!ok) {
      await _throttleFail('haus', acctKey, ACCOUNT_LOCK_THRESHOLD, ACCOUNT_LOCK_SEC)
      await _throttleFail('haus', ipKey, IP_LOCK_THRESHOLD, IP_LOCK_SEC)
      return res.json({ ok: false, error: 'Invalid username or password' })
    }
    // Transparent re-hash: an account on the legacy scheme is migrated the first
    // time it signs in, without anyone being locked out.
    if (needsUpgrade) {
      await _pgRetry(`UPDATE haus_users SET password_hash=$1 WHERE user_id=$2`,
        [_hashPassword(password), row.user_id]).catch(e => console.warn('[auth] rehash failed:', e.message))
      console.log(`[auth] upgraded ${row.username} to scrypt`)
    }
    const user = {
      user_id: row.user_id,
      username: row.username,
      display_name: row.display_name,
      role: row.role || 'user',
      must_change_password: row.must_change_password === true
    }
    await _throttleClear('haus', acctKey)
    await _regenerateSession(req)
    req.session.user = user
    res.json({ ok: true, user })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy()
  res.json({ ok: true })
})

app.get('/api/auth/me', (req, res) => {
  res.json({ user: req.session?.user || null })
})

app.post('/api/auth/change-password', async (req, res) => {
  const { username, oldPassword, newPassword } = req.body
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    if (!newPassword || String(newPassword).length < 12) {
      return res.json({ ok: false, error: 'New password must be at least 12 characters' })
    }
    const cur = await _pgRetry(
      `SELECT user_id, password_hash FROM haus_users WHERE LOWER(username)=LOWER($1)`, [username])
    const row = cur.rows[0]
    if (!row) return res.json({ ok: false, error: 'Current password incorrect' })
    if (!_verifyPassword(oldPassword || '', row.password_hash).ok) {
      return res.json({ ok: false, error: 'Current password incorrect' })
    }
    await _pgRetry(
      `UPDATE haus_users SET password_hash=$1, must_change_password=false WHERE user_id=$2`,
      [_hashPassword(newPassword), row.user_id])
    if (req.session?.user?.user_id === row.user_id) req.session.user.must_change_password = false
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ─── Password reset requests (admin review) ────────────────────────────────
// A client or composer who forgot their password hits "Forgot password?" on
// their own login screen, which creates a row here (see /api/portal/request-reset
// and /api/writer-portal/request-reset above) -- no email is ever sent. An
// admin reviews pending requests here and approves or denies each one by hand.
// Admin-only, enforced below by path prefix (same style as the royalty-tracker
// and cue-sheet-delete guards further up) since these routes carry a :id param
// ADMIN_ROUTES' exact-string match can't express.
app.get('/api/admin/reset-requests', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const r = await _pgRetry(
      `SELECT id, scope, identifier, status, requested_ip, requested_at, approved_at, used_at
         FROM password_reset_requests
        ORDER BY (status = 'pending') DESC, requested_at DESC
        LIMIT 50`)
    res.json({ ok: true, requests: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Generates the real token right here, at approval time, and returns it to
// the admin exactly once -- only its hash is ever written to the database, so
// nothing recoverable from a DB read alone can be used to reset the password.
app.post('/api/admin/reset-requests/:id/approve', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const cur = await _pgRetry(`SELECT id, scope, identifier, status FROM password_reset_requests WHERE id=$1`, [req.params.id])
    const row = cur.rows[0]
    if (!row) return res.status(404).json({ ok: false, error: 'No such request' })
    if (row.status !== 'pending') return res.json({ ok: false, error: `This request is already "${row.status}".` })
    const token = _genResetToken()
    await _pgRetry(
      `UPDATE password_reset_requests
          SET status='approved', token_hash=$1, token_expires_at=now() + ($2 * interval '1 second'),
              approved_at=now(), approved_by=$3
        WHERE id=$4`,
      [_hashResetToken(token), RESET_TOKEN_TTL_SEC, req.session.user.user_id, row.id])
    const link = `${req.protocol}://${req.get('host')}/reset-password.html?scope=${row.scope}&id=${row.id}&token=${token}`
    res.json({ ok: true, link, expiresInMinutes: Math.round(RESET_TOKEN_TTL_SEC / 60) })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})
app.post('/api/admin/reset-requests/:id/deny', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const r = await _pgRetry(
      `UPDATE password_reset_requests SET status='denied' WHERE id=$1 AND status='pending' RETURNING id`,
      [req.params.id])
    if (!r.rowCount) return res.json({ ok: false, error: 'No such pending request' })
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// POST /api/password-reset/complete -- the public page the admin's link points
// to (reset-password.html). Public by necessity: the person isn't logged in
// yet, that's the whole point. haus_users is deliberately not reachable here
// at all (see the password_reset_requests CHECK constraint) -- the desktop
// app's own login is on a different, older hash scheme, and a scrypt-format
// password from this endpoint would break it; see reset-password.html's
// comment for the full reasoning.
app.post('/api/password-reset/complete', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const { scope, id, token, newPassword } = req.body
  if (!['portal', 'writer'].includes(scope)) return res.json({ ok: false, error: 'Invalid reset link.' })
  if (!newPassword || String(newPassword).length < 12) {
    return res.json({ ok: false, error: 'New password must be at least 12 characters' })
  }
  try {
    const cur = await _pgRetry(
      `SELECT id, scope, identifier, status, token_hash, token_expires_at
         FROM password_reset_requests WHERE id=$1 AND scope=$2`,
      [id, scope])
    const row = cur.rows[0]
    const genericError = { ok: false, error: 'This reset link is invalid or has expired.' }
    if (!row || row.status !== 'approved' || !row.token_hash) return res.json(genericError)
    if (new Date(row.token_expires_at) < new Date()) return res.json(genericError)
    const presented = Buffer.from(_hashResetToken(String(token || '')), 'utf8')
    const stored = Buffer.from(row.token_hash, 'utf8')
    const match = presented.length === stored.length && crypto.timingSafeEqual(presented, stored)
    if (!match) return res.json(genericError)

    const table = scope === 'portal' ? 'portal_users' : 'writer_portal_users'
    const idCol = scope === 'portal' ? 'portal_user_id' : 'writer_portal_user_id'
    await _pgRetry(
      `UPDATE ${table} SET password_hash=$1, must_change_password=false WHERE LOWER(email)=$2`,
      [_hashPassword(newPassword), row.identifier])
    await _pgRetry(`UPDATE password_reset_requests SET status='used', used_at=now() WHERE id=$1`, [row.id])
    await _throttleClear(scope, `acct:${row.identifier}`) // a legitimate reset also clears any login lockout
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// HAUS is a two-person shop (Erik + Kyle) and Erik is the point of contact for
// every client — there is no per-client rep assignment to manage.
const HAUS_REP = 'Erik Steinert'

// ─── Client Portal routes ───────────────────────────────────────────────────
// Producers/clients (the `clients` table) log in here with their own email +
// password, entirely separate from haus_users admin login. Every query below
// is scoped by req.session.portalUser.client_id so one client can never see
// another's briefs, pitches, licenses, or messages.
app.post('/api/portal/auth/login', async (req, res) => {
  const { email, password } = req.body
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const ip = req.ip || 'unknown'
  const acctKey = `acct:${String(email || '').toLowerCase()}`
  const ipKey = `ip:${ip}`
  try {
    const acctThrottle = await _throttleStatus('portal', acctKey)
    const ipThrottle = await _throttleStatus('portal', ipKey)
    if (acctThrottle.locked || ipThrottle.locked) {
      const retryAfterSec = Math.max(acctThrottle.retryAfterSec || 0, ipThrottle.retryAfterSec || 0)
      return res.status(429).json({ ok: false, error: `Too many failed attempts. Try again in ${Math.ceil(retryAfterSec / 60)} minute(s).` })
    }
    const result = await _pgRetry(
      `SELECT pu.portal_user_id, pu.client_id, pu.email, pu.display_name,
              pu.password_hash, pu.must_change_password,
              c.name AS client_name
         FROM portal_users pu
         JOIN clients c ON c.id = pu.client_id
        WHERE LOWER(pu.email) = LOWER($1)`,
      [email]
    )
    const row = result.rows[0]
    if (!row) {
      _verifyPassword(password || '', _DUMMY_HASH)
      await _throttleFail('portal', acctKey, ACCOUNT_LOCK_THRESHOLD, ACCOUNT_LOCK_SEC)
      await _throttleFail('portal', ipKey, IP_LOCK_THRESHOLD, IP_LOCK_SEC)
      return res.json({ ok: false, error: 'Invalid email or password' })
    }
    const { ok, needsUpgrade } = _verifyPassword(password || '', row.password_hash)
    if (!ok) {
      await _throttleFail('portal', acctKey, ACCOUNT_LOCK_THRESHOLD, ACCOUNT_LOCK_SEC)
      await _throttleFail('portal', ipKey, IP_LOCK_THRESHOLD, IP_LOCK_SEC)
      return res.json({ ok: false, error: 'Invalid email or password' })
    }
    if (needsUpgrade) {
      await _pgRetry(`UPDATE portal_users SET password_hash=$1 WHERE portal_user_id=$2`,
        [_hashPassword(password), row.portal_user_id]).catch(e => console.warn('[portal-auth] rehash failed:', e.message))
    }
    const portalUser = {
      portal_user_id: row.portal_user_id,
      client_id: row.client_id,
      email: row.email,
      display_name: row.display_name,
      client_name: row.client_name,
      haus_rep: HAUS_REP,
      must_change_password: row.must_change_password === true
    }
    await _throttleClear('portal', acctKey)
    await _regenerateSession(req)
    req.session.portalUser = portalUser
    res.json({ ok: true, user: portalUser })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/portal/auth/logout', (req, res) => {
  req.session.destroy()
  res.json({ ok: true })
})

app.get('/api/portal/auth/me', (req, res) => {
  res.json({ user: req.session?.portalUser || null })
})

app.post('/api/portal/auth/change-password', async (req, res) => {
  const { oldPassword, newPassword } = req.body
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const pu = req.session?.portalUser
  if (!pu) return res.status(401).json({ ok: false, error: 'Not logged in' })
  try {
    if (!newPassword || String(newPassword).length < 12) {
      return res.json({ ok: false, error: 'New password must be at least 12 characters' })
    }
    const cur = await _pgRetry(`SELECT password_hash FROM portal_users WHERE portal_user_id=$1`, [pu.portal_user_id])
    const row = cur.rows[0]
    if (!row || !_verifyPassword(oldPassword || '', row.password_hash).ok) {
      return res.json({ ok: false, error: 'Current password incorrect' })
    }
    await _pgRetry(`UPDATE portal_users SET password_hash=$1, must_change_password=false WHERE portal_user_id=$2`,
      [_hashPassword(newPassword), pu.portal_user_id])
    req.session.portalUser.must_change_password = false
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// POST /api/portal/request-reset -- "Forgot password?" on the client-portal
// login screen. Never reveals whether the email exists (same response either
// way) and never emails anyone -- there's no email-sending capability in this
// app. It just drops a row an admin can see and approve in the Workspace.
app.post('/api/portal/request-reset', async (req, res) => {
  const GENERIC_OK = { ok: true, message: "If that email has a client-portal login, we've let the HAUS team know. They'll be in touch with a reset link." }
  if (!pgPool) return res.json(GENERIC_OK)
  const email = String(req.body?.email || '').trim().toLowerCase()
  const ip = req.ip || 'unknown'
  if (!email) return res.json(GENERIC_OK)
  try {
    const acctThrottle = await _throttleStatus('reset-portal', `acct:${email}`)
    const ipThrottle = await _throttleStatus('reset-portal', `ip:${ip}`)
    if (acctThrottle.locked || ipThrottle.locked) return res.json(GENERIC_OK) // don't reveal throttling either
    await _throttleFail('reset-portal', `acct:${email}`, RESET_REQUEST_ACCOUNT_THRESHOLD, RESET_REQUEST_WINDOW_SEC)
    await _throttleFail('reset-portal', `ip:${ip}`, RESET_REQUEST_IP_THRESHOLD, RESET_REQUEST_WINDOW_SEC)
    const exists = await _pgRetry(`SELECT 1 FROM portal_users WHERE LOWER(email)=$1`, [email])
    if (exists.rowCount) {
      await _pgRetry(
        `INSERT INTO password_reset_requests (scope, identifier, requested_ip) VALUES ('portal', $1, $2)`,
        [email, ip])
    }
  } catch (e) { console.warn('[reset-request] portal failed:', e.message) }
  res.json(GENERIC_OK)
})

// ─── Writer/Composer Portal routes ──────────────────────────────────────────
// producer.html's real backend. A writer logs in with their own email +
// password (writer_portal_users), scoped by composer_id -- req.session.writerUser,
// never req.session.user or .portalUser. "my-titles" is the one real, DB-backed
// replacement for producer.html's old fake ALL_ASSIGNMENTS mock: every title
// whose team belongs to this composer (teams.composer_full_id = composer_id),
// with whether mix stems exist as a stand-in delivery signal. The old
// Assignments (Pending/In Progress/Needs Review/Delivered workflow) and Ideas
// (pitch submissions) concepts are NOT wired here -- neither has a real data
// model anywhere in this codebase yet (even the main app's own Assignments tab
// at index.html is a hardcoded in-memory array, not a DB table) -- so building
// those for real is its own follow-up, not assumed here.
app.post('/api/writer-portal/auth/login', async (req, res) => {
  const { email, password } = req.body
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const ip = req.ip || 'unknown'
  const acctKey = `acct:${String(email || '').toLowerCase()}`
  const ipKey = `ip:${ip}`
  try {
    const acctThrottle = await _throttleStatus('writer', acctKey)
    const ipThrottle = await _throttleStatus('writer', ipKey)
    if (acctThrottle.locked || ipThrottle.locked) {
      const retryAfterSec = Math.max(acctThrottle.retryAfterSec || 0, ipThrottle.retryAfterSec || 0)
      return res.status(429).json({ ok: false, error: `Too many failed attempts. Try again in ${Math.ceil(retryAfterSec / 60)} minute(s).` })
    }
    const result = await _pgRetry(
      `SELECT wpu.writer_portal_user_id, wpu.composer_id, wpu.email, wpu.display_name,
              wpu.password_hash, wpu.must_change_password,
              c.full_name AS composer_name
         FROM writer_portal_users wpu
         JOIN composers c ON c.composer_id = wpu.composer_id
        WHERE LOWER(wpu.email) = LOWER($1)`,
      [email]
    )
    const row = result.rows[0]
    if (!row) {
      _verifyPassword(password || '', _DUMMY_HASH)
      await _throttleFail('writer', acctKey, ACCOUNT_LOCK_THRESHOLD, ACCOUNT_LOCK_SEC)
      await _throttleFail('writer', ipKey, IP_LOCK_THRESHOLD, IP_LOCK_SEC)
      return res.json({ ok: false, error: 'Invalid email or password' })
    }
    const { ok, needsUpgrade } = _verifyPassword(password || '', row.password_hash)
    if (!ok) {
      await _throttleFail('writer', acctKey, ACCOUNT_LOCK_THRESHOLD, ACCOUNT_LOCK_SEC)
      await _throttleFail('writer', ipKey, IP_LOCK_THRESHOLD, IP_LOCK_SEC)
      return res.json({ ok: false, error: 'Invalid email or password' })
    }
    if (needsUpgrade) {
      await _pgRetry(`UPDATE writer_portal_users SET password_hash=$1 WHERE writer_portal_user_id=$2`,
        [_hashPassword(password), row.writer_portal_user_id]).catch(e => console.warn('[writer-portal-auth] rehash failed:', e.message))
    }
    const writerUser = {
      writer_portal_user_id: row.writer_portal_user_id,
      composer_id: row.composer_id,
      email: row.email,
      display_name: row.display_name,
      composer_name: row.composer_name,
      must_change_password: row.must_change_password === true
    }
    await _throttleClear('writer', acctKey)
    await _regenerateSession(req)
    req.session.writerUser = writerUser
    res.json({ ok: true, user: writerUser })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/writer-portal/auth/logout', (req, res) => {
  req.session.destroy()
  res.json({ ok: true })
})

app.get('/api/writer-portal/auth/me', (req, res) => {
  res.json({ user: req.session?.writerUser || null })
})

app.post('/api/writer-portal/auth/change-password', async (req, res) => {
  const { oldPassword, newPassword } = req.body
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const wu = req.session?.writerUser
  if (!wu) return res.status(401).json({ ok: false, error: 'Not logged in' })
  try {
    if (!newPassword || String(newPassword).length < 12) {
      return res.json({ ok: false, error: 'New password must be at least 12 characters' })
    }
    const cur = await _pgRetry(`SELECT password_hash FROM writer_portal_users WHERE writer_portal_user_id=$1`, [wu.writer_portal_user_id])
    const row = cur.rows[0]
    if (!row || !_verifyPassword(oldPassword || '', row.password_hash).ok) {
      return res.json({ ok: false, error: 'Current password incorrect' })
    }
    await _pgRetry(`UPDATE writer_portal_users SET password_hash=$1, must_change_password=false WHERE writer_portal_user_id=$2`,
      [_hashPassword(newPassword), wu.writer_portal_user_id])
    req.session.writerUser.must_change_password = false
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// POST /api/writer-portal/request-reset -- "Forgot password?" on the composer
// portal login screen. Same shape and same reasoning as /api/portal/request-reset:
// generic response either way, no email sent, an admin approves it by hand.
app.post('/api/writer-portal/request-reset', async (req, res) => {
  const GENERIC_OK = { ok: true, message: "If that email has a composer-portal login, we've let the HAUS team know. They'll be in touch with a reset link." }
  if (!pgPool) return res.json(GENERIC_OK)
  const email = String(req.body?.email || '').trim().toLowerCase()
  const ip = req.ip || 'unknown'
  if (!email) return res.json(GENERIC_OK)
  try {
    const acctThrottle = await _throttleStatus('reset-writer', `acct:${email}`)
    const ipThrottle = await _throttleStatus('reset-writer', `ip:${ip}`)
    if (acctThrottle.locked || ipThrottle.locked) return res.json(GENERIC_OK)
    await _throttleFail('reset-writer', `acct:${email}`, RESET_REQUEST_ACCOUNT_THRESHOLD, RESET_REQUEST_WINDOW_SEC)
    await _throttleFail('reset-writer', `ip:${ip}`, RESET_REQUEST_IP_THRESHOLD, RESET_REQUEST_WINDOW_SEC)
    const exists = await _pgRetry(`SELECT 1 FROM writer_portal_users WHERE LOWER(email)=$1`, [email])
    if (exists.rowCount) {
      await _pgRetry(
        `INSERT INTO password_reset_requests (scope, identifier, requested_ip) VALUES ('writer', $1, $2)`,
        [email, ip])
    }
  } catch (e) { console.warn('[reset-request] writer failed:', e.message) }
  res.json(GENERIC_OK)
})

// GET /api/writer-portal/my-assignments -- every assignment handed to this
// composer, scoped server-side off the session (never off anything the
// client sends), newest first, with its files/deliverables attached.
app.get('/api/writer-portal/my-assignments', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const composerId = req.session?.writerUser?.composer_id
  if (!composerId) return res.status(401).json({ ok: false, error: 'Not logged in' })
  try {
    const result = await _pgRetry(
      `SELECT a.assignment_id, a.title, a.type, a.track, a.brief_text, a.priority,
              a.status, a.due_date, a.notes, a.created_at,
              COALESCE(
                (SELECT json_agg(json_build_object('filename', f.filename, 'kind', f.kind) ORDER BY f.added_at)
                   FROM assignment_files f WHERE f.assignment_id = a.assignment_id),
                '[]'
              ) AS files
         FROM assignments a
        WHERE a.composer_id = $1
        ORDER BY a.created_at DESC`,
      [composerId]
    )
    res.json({ ok: true, assignments: result.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// POST /api/writer-portal/assignments/:id/status -- a composer can move their
// own assignment forward (Pending -> In Progress -> Needs Review) but cannot
// mark it Delivered themselves -- that's the admin's approval step in
// index.html's Assignments tab (the "Approve" button), matching how the
// status workflow already works there. Ownership is re-checked here, not
// just assumed from the list the composer was shown.
const WRITER_ALLOWED_TRANSITIONS = {
  'Pending': ['In Progress'],
  'In Progress': ['Needs Review'],
  'Needs Review': ['In Progress'] // allowed to pull back and keep working
}
app.post('/api/writer-portal/assignments/:id/status', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const composerId = req.session?.writerUser?.composer_id
  if (!composerId) return res.status(401).json({ ok: false, error: 'Not logged in' })
  const { status } = req.body
  try {
    const cur = await _pgRetry(
      `SELECT status FROM assignments WHERE assignment_id = $1 AND composer_id = $2`,
      [req.params.id, composerId]
    )
    const row = cur.rows[0]
    if (!row) return res.status(404).json({ ok: false, error: 'No such assignment' })
    const allowed = WRITER_ALLOWED_TRANSITIONS[row.status] || []
    if (!allowed.includes(status)) {
      return res.status(403).json({ ok: false, error: `Cannot move an assignment from "${row.status}" to "${status}"` })
    }
    await _pgRetry(
      `UPDATE assignments SET status = $1, updated_at = now() WHERE assignment_id = $2`,
      [status, req.params.id]
    )
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// GET /api/writer-portal/notifications -- this composer's notifications,
// newest first, scoped server-side off the session. Includes an
// unread_count convenience field so the frontend can show a badge without a
// second round trip.
app.get('/api/writer-portal/notifications', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const composerId = req.session?.writerUser?.composer_id
  if (!composerId) return res.status(401).json({ ok: false, error: 'Not logged in' })
  try {
    const result = await _pgRetry(
      `SELECT notification_id, assignment_id, type, message, read_at, created_at
         FROM writer_notifications
        WHERE composer_id = $1
        ORDER BY created_at DESC
        LIMIT 100`,
      [composerId]
    )
    const unread = await _pgRetry(
      `SELECT COUNT(*)::int AS n FROM writer_notifications WHERE composer_id = $1 AND read_at IS NULL`,
      [composerId]
    )
    res.json({ ok: true, notifications: result.rows, unread_count: unread.rows[0].n })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// POST /api/writer-portal/notifications/:id/read -- ownership re-checked via
// the WHERE clause itself (composer_id = session's own), not assumed from
// what the composer was shown.
app.post('/api/writer-portal/notifications/:id/read', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const composerId = req.session?.writerUser?.composer_id
  if (!composerId) return res.status(401).json({ ok: false, error: 'Not logged in' })
  try {
    const result = await _pgRetry(
      `UPDATE writer_notifications SET read_at = now()
        WHERE notification_id = $1 AND composer_id = $2 AND read_at IS NULL
        RETURNING notification_id`,
      [req.params.id, composerId]
    )
    res.json({ ok: true, updated: result.rowCount })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// GET /api/writer-portal/my-titles -- every title belonging to this composer's
// team(s), scoped server-side by composer_id (never trusts anything from the
// client about which composer to show). has_stems is a delivery stand-in --
// whether any mix_stems row exists for the title -- since there is no real
// per-title assignment-status column anywhere to report instead.
app.get('/api/writer-portal/my-titles', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const composerId = req.session?.writerUser?.composer_id
  if (!composerId) return res.status(401).json({ ok: false, error: 'Not logged in' })
  try {
    const result = await _pgRetry(
      `SELECT t.title_id, t.title, t.sku_root, t.genre, t.status, t.date_added,
              tm.team_id,
              EXISTS(SELECT 1 FROM mix_stems ms WHERE ms.title_id = t.title_id) AS has_stems
         FROM titles t
         JOIN teams tm ON tm.team_id = t.team_id
        WHERE tm.composer_full_id = $1
        ORDER BY t.date_added DESC, t.title`,
      [composerId]
    )
    res.json({ ok: true, titles: result.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Overview ────────────────────────────────────────────────────────────
app.get('/api/portal/overview', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const clientId = req.session.portalUser.client_id
  try {
    const [pitches, briefs, licenses, messages, client] = await Promise.all([
      _pgRetry(`SELECT COUNT(*)::int AS n FROM pitches WHERE client_id=$1 AND status='pending'`, [clientId]),
      _pgRetry(`SELECT COUNT(*)::int AS n FROM briefs WHERE client_id=$1 AND status='active'`, [clientId]),
      _pgRetry(`SELECT COUNT(*)::int AS n FROM licenses WHERE client_id=$1 AND (expires_at IS NULL OR expires_at >= CURRENT_DATE)`, [clientId]),
      _pgRetry(`SELECT COUNT(*)::int AS n FROM portal_messages WHERE client_id=$1 AND sender_type='haus_rep' AND read_at IS NULL`, [clientId]),
      _pgRetry(`SELECT name FROM clients WHERE id=$1`, [clientId])
    ])
    res.json({
      ok: true,
      client: client.rows[0] ? { ...client.rows[0], haus_rep: HAUS_REP } : null,
      pendingPitches: pitches.rows[0].n,
      activeBriefs: briefs.rows[0].n,
      activeLicenses: licenses.rows[0].n,
      unreadMessages: messages.rows[0].n
    })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Briefs ───────────────────────────────────────────────────────────────
app.get('/api/portal/briefs', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const result = await _pgRetry(
      `SELECT brief_id, title, description, mood_tags, budget_type, due_date, status, created_at
         FROM briefs WHERE client_id=$1 ORDER BY created_at DESC`,
      [req.session.portalUser.client_id]
    )
    res.json({ ok: true, briefs: result.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/portal/briefs', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const { title, description, mood_tags, budget_type, due_date } = req.body
  if (!title || !String(title).trim()) return res.json({ ok: false, error: 'Title is required' })
  try {
    const result = await _pgRetry(
      `INSERT INTO briefs (client_id, title, description, mood_tags, budget_type, due_date, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', $7)
       RETURNING brief_id, title, description, mood_tags, budget_type, due_date, status, created_at`,
      [req.session.portalUser.client_id, title, description || null,
       Array.isArray(mood_tags) ? mood_tags : [], budget_type || null, due_date || null,
       req.session.portalUser.portal_user_id]
    )
    res.json({ ok: true, brief: result.rows[0] })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Pitches ──────────────────────────────────────────────────────────────
app.get('/api/portal/pitches', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const result = await _pgRetry(
      `SELECT p.pitch_id, p.brief_id, p.rep_note, p.status, p.created_at, p.responded_at,
              t.sku_root, t.title, t.key, t.bpm, t.mood,
              pg.primary_genre_name
         FROM pitches p
         JOIN titles t ON t.sku_root = p.sku_root
         LEFT JOIN primary_genres pg ON pg.primary_genre_id = t.primary_genre_id
        WHERE p.client_id=$1
        ORDER BY p.created_at DESC`,
      [req.session.portalUser.client_id]
    )
    res.json({ ok: true, pitches: result.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/portal/pitches/:id/respond', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const { status } = req.body
  if (!['approved', 'passed'].includes(status)) return res.json({ ok: false, error: 'status must be approved or passed' })
  try {
    const result = await _pgRetry(
      `UPDATE pitches SET status=$1, responded_at=now()
        WHERE pitch_id=$2 AND client_id=$3
        RETURNING pitch_id, status, responded_at`,
      [status, req.params.id, req.session.portalUser.client_id]
    )
    if (!result.rowCount) return res.status(404).json({ ok: false, error: 'Pitch not found' })
    res.json({ ok: true, pitch: result.rows[0] })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Licenses ─────────────────────────────────────────────────────────────
app.get('/api/portal/licenses', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const result = await _pgRetry(
      `SELECT l.license_id, l.license_type, l.formats, l.expires_at, l.created_at,
              t.sku_root, t.title, b.title AS brief_title
         FROM licenses l
         JOIN titles t ON t.sku_root = l.sku_root
         LEFT JOIN briefs b ON b.brief_id = l.brief_id
        WHERE l.client_id=$1
        ORDER BY l.created_at DESC`,
      [req.session.portalUser.client_id]
    )
    res.json({ ok: true, licenses: result.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Library (browse the full HAUS catalog to pull tracks into a playlist) ──
// Not scoped by client_id — every logged-in client sees the same catalog.
// facets:true also returns the distinct genre/mood lists for filter dropdowns,
// asked for once by the client and cached client-side rather than on every search.
app.get('/api/portal/library', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const q      = (req.query.q || '').trim()
    const genre  = (req.query.genre || '').trim()
    const mood   = (req.query.mood || '').trim()
    const limit  = Math.min(parseInt(req.query.limit, 10) || 50, 200)
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0)

    const where = []
    const params = []
    if (q) { params.push(`%${q}%`); where.push(`t.title ILIKE $${params.length}`) }
    if (genre) { params.push(genre); where.push(`pg.primary_genre_name = $${params.length}`) }
    if (mood) { params.push(`%${mood}%`); where.push(`t.mood ILIKE $${params.length}`) }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

    params.push(limit, offset)
    const result = await _pgRetry(
      `SELECT t.sku_root, t.title, t.key, t.bpm, t.mood, pg.primary_genre_name
         FROM titles t
         LEFT JOIN primary_genres pg ON pg.primary_genre_id = t.primary_genre_id
         ${whereSql}
        ORDER BY t.title
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    )

    let facets = undefined
    if (req.query.facets === 'true') {
      const [genres, moods] = await Promise.all([
        _pgRetry(`SELECT DISTINCT primary_genre_name FROM primary_genres ORDER BY primary_genre_name`),
        _pgRetry(`SELECT DISTINCT mood FROM titles WHERE mood IS NOT NULL AND mood <> '' ORDER BY mood LIMIT 200`)
      ])
      facets = { genres: genres.rows.map(r => r.primary_genre_name), moods: moods.rows.map(r => r.mood) }
    }

    res.json({ ok: true, tracks: result.rows, facets })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Guest catalog browse (guest.html) -- fully public, no login of any kind.
// Deliberately the narrowest possible read: same shape as /api/portal/library
// above (title/key/bpm/mood/genre only), capped lower (max 100 vs 200) and
// with no facets=true support (that's a convenience for the paying-client
// UI, not needed for a simple public search box). No pricing, licensing,
// writer/composer identity, or sku_root-adjacent internal fields -- sku_root
// itself is omitted too, since it's an internal catalog identifier, not
// something a guest has any use for.
app.get('/api/public/catalog', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const q      = (req.query.q || '').trim()
    const genre  = (req.query.genre || '').trim()
    const mood   = (req.query.mood || '').trim()
    const limit  = Math.min(parseInt(req.query.limit, 10) || 30, 100)
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0)

    const where = []
    const params = []
    if (q) { params.push(`%${q}%`); where.push(`t.title ILIKE $${params.length}`) }
    if (genre) { params.push(genre); where.push(`pg.primary_genre_name = $${params.length}`) }
    if (mood) { params.push(`%${mood}%`); where.push(`t.mood ILIKE $${params.length}`) }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

    params.push(limit, offset)
    const result = await _pgRetry(
      `SELECT t.title, t.key, t.bpm, t.mood, pg.primary_genre_name
         FROM titles t
         LEFT JOIN primary_genres pg ON pg.primary_genre_id = t.primary_genre_id
         ${whereSql}
        ORDER BY t.title
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    )

    const [genres, moods] = await Promise.all([
      _pgRetry(`SELECT DISTINCT primary_genre_name FROM primary_genres ORDER BY primary_genre_name`),
      _pgRetry(`SELECT DISTINCT mood FROM titles WHERE mood IS NOT NULL AND mood <> '' ORDER BY mood LIMIT 200`)
    ])

    res.json({
      ok: true,
      tracks: result.rows,
      facets: { genres: genres.rows.map(r => r.primary_genre_name), moods: moods.rows.map(r => r.mood) }
    })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Playlists — clients build their own from the library; HAUS staff can
// still create/curate these too once that admin UI exists (not built yet) ──
app.get('/api/portal/playlists', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const playlists = await _pgRetry(
      `SELECT playlist_id, name, share_token, created_by, created_at
         FROM portal_playlists WHERE client_id=$1 ORDER BY created_at DESC`,
      [req.session.portalUser.client_id]
    )
    // Was one query per playlist (N+1, via Promise.all). One query for every
    // playlist's tracks instead, grouped here in JS -- same output shape,
    // same per-playlist ordering, one round trip to Neon instead of N.
    const playlistIds = playlists.rows.map(pl => pl.playlist_id)
    const tracksByPlaylist = {}
    if (playlistIds.length) {
      const allTracks = await _pgRetry(
        `SELECT ppt.playlist_id, t.sku_root, t.title, t.key, t.bpm
           FROM portal_playlist_tracks ppt
           JOIN titles t ON t.sku_root = ppt.sku_root
          WHERE ppt.playlist_id = ANY($1::int[])
          ORDER BY ppt.playlist_id, ppt.sort_order`,
        [playlistIds]
      )
      for (const row of allTracks.rows) {
        const { playlist_id, ...track } = row
        ;(tracksByPlaylist[playlist_id] ||= []).push(track)
      }
    }
    const withTracks = playlists.rows.map(pl => ({ ...pl, tracks: tracksByPlaylist[pl.playlist_id] || [] }))
    res.json({ ok: true, playlists: withTracks })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/portal/playlists', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const { name } = req.body
  if (!name || !String(name).trim()) return res.json({ ok: false, error: 'Playlist name is required' })
  try {
    const pu = req.session.portalUser
    const result = await _pgRetry(
      `INSERT INTO portal_playlists (client_id, name, created_by)
       VALUES ($1, $2, $3)
       RETURNING playlist_id, name, share_token, created_by, created_at`,
      [pu.client_id, name, pu.display_name]
    )
    res.json({ ok: true, playlist: { ...result.rows[0], tracks: [] } })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.delete('/api/portal/playlists/:id', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const result = await _pgRetry(
      `DELETE FROM portal_playlists WHERE playlist_id=$1 AND client_id=$2`,
      [req.params.id, req.session.portalUser.client_id]
    )
    if (!result.rowCount) return res.status(404).json({ ok: false, error: 'Playlist not found' })
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/portal/playlists/:id/tracks', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const { sku_root } = req.body
  if (!sku_root) return res.json({ ok: false, error: 'sku_root is required' })
  try {
    // Ownership check — the playlist must belong to this client.
    const owns = await _pgRetry(
      `SELECT 1 FROM portal_playlists WHERE playlist_id=$1 AND client_id=$2`,
      [req.params.id, req.session.portalUser.client_id]
    )
    if (!owns.rowCount) return res.status(404).json({ ok: false, error: 'Playlist not found' })

    const pos = await _pgRetry(
      `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM portal_playlist_tracks WHERE playlist_id=$1`,
      [req.params.id]
    )
    await _pgRetry(
      `INSERT INTO portal_playlist_tracks (playlist_id, sku_root, sort_order)
       VALUES ($1, $2, $3) ON CONFLICT (playlist_id, sku_root) DO NOTHING`,
      [req.params.id, sku_root, pos.rows[0].next]
    )
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.delete('/api/portal/playlists/:id/tracks/:skuRoot', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const owns = await _pgRetry(
      `SELECT 1 FROM portal_playlists WHERE playlist_id=$1 AND client_id=$2`,
      [req.params.id, req.session.portalUser.client_id]
    )
    if (!owns.rowCount) return res.status(404).json({ ok: false, error: 'Playlist not found' })
    await _pgRetry(
      `DELETE FROM portal_playlist_tracks WHERE playlist_id=$1 AND sku_root=$2`,
      [req.params.id, req.params.skuRoot]
    )
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Messages ─────────────────────────────────────────────────────────────
app.get('/api/portal/messages', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const clientId = req.session.portalUser.client_id
    const result = await _pgRetry(
      `SELECT message_id, sender_type, sender_name, body, created_at, read_at
         FROM portal_messages WHERE client_id=$1 ORDER BY created_at ASC`,
      [clientId]
    )
    _pgRetry(
      `UPDATE portal_messages SET read_at=now() WHERE client_id=$1 AND sender_type='haus_rep' AND read_at IS NULL`,
      [clientId]
    ).catch(e => console.warn('[portal-messages] mark-read failed:', e.message))
    res.json({ ok: true, messages: result.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/portal/messages', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const { body } = req.body
  if (!body || !String(body).trim()) return res.json({ ok: false, error: 'Message body is required' })
  try {
    const pu = req.session.portalUser
    const result = await _pgRetry(
      `INSERT INTO portal_messages (client_id, sender_type, sender_id, sender_name, body)
       VALUES ($1, 'portal_user', $2, $3, $4)
       RETURNING message_id, sender_type, sender_name, body, created_at`,
      [pu.client_id, pu.portal_user_id, pu.display_name, body]
    )
    res.json({ ok: true, message: result.rows[0] })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ─── PostgreSQL routes ─────────────────────────────────────────────────────
app.post('/api/pg/connect', async (req, res) => {
  const { connStr } = req.body
  try {
    const newPool = new Pool({
      connectionString: connStr,
      ssl: { rejectUnauthorized: false },
      keepAlive: true,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 0,
      // Added 2026-09-18: this pool replaces the boot-time pgPool (see below)
      // whenever the app calls /api/pg/connect -- which index.html does
      // automatically on page load, even while logged out. Without these,
      // every reconnect silently threw away the statement_timeout/query_timeout
      // fix from 2026-09-17, which is why hangs kept coming back with no
      // code change: the boot pool was fine, but this one replaced it.
      statement_timeout: 20000,
      query_timeout: 25000,
    })
    // MUST attach an error handler BEFORE the pool is used. node-postgres emits
    // 'error' on the pool when an IDLE client dies (Neon drops them routinely). An
    // unhandled 'error' event becomes an uncaughtException and kills the process --
    // the boot pool above has a handler, this reconnect pool did not, so any
    // reconnect left the server one idle disconnect from dying mid-request. That is
    // what took it down during the CORRECTIONS run on 2026-09-04.
    newPool.on('error', err => console.error('[pool] idle client error (handled):', err.message))
    newPool.on('connect', () => console.log('[pool] client connected'))
    newPool.on('remove', () => console.log('[pool] client removed'))

    // Test the new pool before switching
    const client = await newPool.connect()
    client.release()

    // Switch to new pool WITHOUT ending old one — let connections drain naturally
    // Ending the pool aggressively causes "Cannot use a pool after calling end" errors
    const oldPool = pgPool
    pgPool = newPool

    // Async drain old pool in background (don't block reconnect)
    if (oldPool) {
      setTimeout(() => {
        oldPool.end().catch(e => console.warn('[pg] old pool drain error:', e.message))
      }, 5000)  // Give 5 seconds for existing queries to finish
    }
    // Run schema migrations - create tables if they don't exist
    await _pgRetry(`
      CREATE TABLE IF NOT EXISTS playlists (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL,
        name TEXT NOT NULL,
        client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `, [], 'pg-connect playlists table').catch(() => {})
    await _pgRetry(`
      CREATE TABLE IF NOT EXISTS playlist_tracks (
        playlist_id UUID NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
        sku_root TEXT NOT NULL,
        position INTEGER DEFAULT 1,
        PRIMARY KEY (playlist_id, sku_root)
      )
    `, [], 'pg-connect playlist_tracks table').catch(() => {})
    await _pgRetry(`ALTER TABLE playlists ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL`, [], 'pg-connect playlists client_id').catch(() => {})
    await _pgRetry(`ALTER TABLE lots ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL`, [], 'pg-connect lots client_id').catch(() => {})
    await _pgRetry(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL`, [], 'pg-connect projects client_id').catch(() => {})
    // lots.lot_id had NO index at all (only fm_pk, unrelated) until found and
    // fixed live 2026-11-17. loadCatalogPG()'s per-title "most recent lot"
    // LATERAL join to lots was forced into a full sequential scan of lots for
    // every one of 33,011 titles -- ~4s of the Collection page's load time.
    // Adding this dropped that query from ~4087ms to ~370ms. Codified here so
    // a rebuilt/migrated DB gets it automatically; already created live on
    // the running Neon DB, this statement is now a no-op there.
    await _pgRetry(`CREATE INDEX IF NOT EXISTS idx_lots_lot_id ON lots(lot_id)`, [], 'pg-connect lots lot_id index').catch(() => {})
    // Persist the connection string for auto-connect on restart
    const cfgPath = path.join(os.homedir(), '.haus-workspace-cfg.json')
    let cfg = {}
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) } catch {}
    cfg.pgConn = connStr
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2))
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Restored 2026-09-22 (was deleted 2026-08-12 as a SQL-injection risk, but
// the promised replacement -- specific per-feature routes like
// /api/composers/list -- was never built, and pgQ() in index.html calls
// this directly at 370+ call sites, so deleting it without a replacement
// silently broke Catalog and most other DB-backed admin features.
//
// Restored behind ADMIN_ROUTES (see above) rather than left on the plain
// logged-in-user check it had before: only a haus_users row with
// role='admin' can reach it now. This does not make arbitrary SQL safe --
// an admin session can still run a destructive query by mistake -- but it
// closes off the Client Portal and Artist Portal identities entirely
// (req.session.portalUser / req.session.artistUser never satisfy
// req.session.user, so they can never match this route at all) and matches
// how PUBLIC_ROUTES/ADMIN_ROUTES already gate every other route with
// host-level or bucket-level power. Replacing this with purpose-built
// per-feature routes (the original intent) remains open work -- see
// engineering_notes.md, 2026-09-22 -- tracked separately, not blocking this
// restore, which exists to stop the app being broken today.
app.post('/api/pg/query', async (req, res) => {
  const { sql, params } = req.body
  if (!pgPool) return res.json({ ok: false, error: 'Not connected to database' })
  try {
    const result = await pgPool.query(sql, params || [])
    res.json({ ok: true, rows: result.rows, rowCount: result.rowCount })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.get('/api/pg/status', async (req, res) => {
  if (!pgPool) return res.json({ connected: false })
  try { await _pgRetry('SELECT 1', [], 'pg-status health check'); res.json({ connected: true }) }
  catch { res.json({ connected: false }) }
})

const ebrLotExport = require('./ebr-lot-export')
const ebrAckImport = require('./ebr-ack-import')
const ebrFtp = require('./ebr-ftp')

// Atomically claims the next ebr_export_log sequence number and inserts the
// log row under the same advisory lock generate-ebr-export.js's --live path
// uses (key 771983501, see that script's Fix 3), so ebrAutoRunForLot (lot
// auto-close export) can't race with a concurrent standalone --live run --
// or another lot auto-closing at the same moment -- for the same sequence
// number. Added 2026-09-30 (engineering_notes.md) to close a real gap:
// ebrAutoRunForLot previously called the old, non-transactional
// ebrNextSequence()/ebrLogExport() pair.
//
// Scope note: this endpoint only protects sequence allocation + the log
// row -- it runs entirely server-side in one request, which is what makes
// the transaction possible. The actual xlsx write happens afterward on the
// client via the Electron writeXlsx bridge and is NOT inside this
// transaction (unlike the standalone script, which writes the file
// server-side in the same process and can roll it back). If that write
// fails after this call succeeds, this log row is not automatically
// removed -- it will look like an export that never produced a file. That
// residual case is rarer and less bad than today's un-guarded race (two
// concurrent runs claiming the same sequence number / overwriting the same
// file path), but it isn't fully closed. A complete fix would move the
// whole lot-export (query + xlsx write) server-side into this same
// transaction, mirroring generate-ebr-export.js exactly -- not done here,
// flagged as a follow-up if wanted.
app.post('/api/ebr/claim-export-sequence', async (req, res) => {
  const { skuRoots, senderCode } = req.body
  if (!pgPool) return res.json({ ok: false, error: 'Not connected to database' })
  if (!Array.isArray(skuRoots) || !skuRoots.length) {
    return res.json({ ok: false, error: 'skuRoots (non-empty array) is required' })
  }
  // String(...) rather than assuming senderCode is already a string -- a
  // non-string value here used to throw on .trim() before the try/catch
  // below even started, leaving the request hanging with no response.
  const sss = String(senderCode || 'H03').trim().toUpperCase().slice(0, 3) || 'H03'
  const client = await pgPool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock($1)', [771983501])
    const { rows } = await client.query(`SELECT COALESCE(MAX(sequence_num),0) + 1 AS next FROM ebr_export_log`)
    const seq  = rows[0].next
    const yy   = String(new Date().getFullYear()).slice(-2)
    const nnnn = String(seq).padStart(4, '0')
    const fileName = `EB${yy}${nnnn}${sss}_707.xlsx`
    await client.query(
      `INSERT INTO ebr_export_log (sequence_num, file_name, title_count, sku_list) VALUES ($1,$2,$3,$4)`,
      [seq, fileName, skuRoots.length, skuRoots.join(',')]
    )
    await client.query('COMMIT')
    res.json({ ok: true, sequence: seq, fileName })
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    res.json({ ok: false, error: e.message })
  } finally {
    client.release()
  }
})

// Full server-side lot auto-export (see ebr-lot-export.js). Used by
// ebrAutoRunForLot in index.html when a track-limited lot hits its limit and
// auto-closes -- the query, eligibility filters (including the bad-split
// check), row-building, xlsx write, sequence claim and ebr_export_log insert
// all run in this one request, inside a single advisory-locked transaction,
// so this can no longer race with a concurrent standalone --live run or
// another lot auto-closing at the same time. Added 2026-09-30 -- see
// engineering_notes.md for why the two manual tabs (ebrGenerate /
// ebrGenerateGap) were NOT moved here (they use an Electron save dialog for
// the output path, which can't be driven from a server route).
app.post('/api/ebr/auto-export-lot', async (req, res) => {
  const { lotId, lotName, outDir, senderCode } = req.body
  if (!pgPool) return res.json({ ok: false, error: 'Not connected to database' })
  if (!lotId || !outDir) return res.json({ ok: false, error: 'lotId and outDir are required' })
  // outDir comes straight from the client -- same class of risk _fs/write-file_
  // was locked down for (see the "Auth guard" comment above and _safeWrite).
  // Route it through the same allowlist (hausjup/staging/intake/finish +
  // temp roots + ~/Downloads) instead of trusting it raw; ebrAutoRunForLot
  // only ever sends `${cfg.hausjup}/EBR Exports`, which resolves under the
  // configured hausjup root, so this doesn't change the legitimate path.
  const safeOutDir = _safeWrite(outDir)
  if (!safeOutDir) return res.json({ ok: false, error: 'outDir not allowed' })
  try {
    const result = await ebrLotExport.runLotAutoExport(pgPool, { lotId, lotName, outDir: safeOutDir, senderCode })
    res.json(result)
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// Pulls new MusicMark EBR acknowledgment files from HAUS's own FTP server
// (NOT the MusicMark submission FTP -- separate thing, still blocked on
// credentials, see engineering_notes.md) and imports them with the exact
// same logic the in-app "Import Acknowledgment File" button and
// import-ebr-acks.js already use (ebr-ack-import.js). Unlike that button
// (window.haus.ebr.pickAckFile/readAckFile -- Electron-only, silently
// unavailable in a plain browser session), this is a plain HTTP route, so
// it works for any logged-in user in a browser, no HAUS Workspace.app
// desktop build required.
//
// On-demand only, by design (2026-10-21 decision, see
// handoff-2026-10-21-ebr-ack-ftp-autofetch-spec.md in the project docs) --
// nothing calls this on a timer; a human clicks the button and sees the
// result each time.
//
// Read-only against the FTP server: never deletes/moves/renames anything
// there. "Already imported" is tracked purely by filename against
// ebr_acknowledgments.source_file (ebrAckImport.alreadyImported) -- see
// that file for the accepted limitation on filename reuse.
//
// Requires FTP_ACK_HOST / FTP_ACK_USER / FTP_ACK_PASS (and optionally
// FTP_ACK_PORT / FTP_ACK_DIR / FTP_ACK_SECURE) set in the server's own
// environment -- never taken from the request, never hardcoded.
app.post('/api/ebr/fetch-acks-from-ftp', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Not connected to database' })
  const cfg = ebrFtp.configFromEnv()
  if (!cfg) {
    return res.json({ ok: false, error: 'FTP_ACK_HOST / FTP_ACK_USER / FTP_ACK_PASS are not set on the server' })
  }

  // Every DB call below goes through _pgRetry (db.query), which calls
  // pgPool.query() fresh each time -- a new connection per call, never one
  // sticky client held across multiple queries -- and retries a transient
  // Neon connection drop with backoff, same as the rest of this file.
  //
  // This replaced an earlier version (2026-10-21) that checked out ONE
  // client and held it across all N downloaded files' worth of per-row
  // import queries: the first real run downloaded 20 files fine (after an
  // earlier fix stopped holding a client across the slow FTP step itself),
  // then died partway through importing them with "Connection terminated
  // unexpectedly" -- and because every query after that point reused the
  // same now-dead client, the whole import failed instead of just the one
  // query that hit the drop. Per-query retry via the pool fixes both: a
  // single dropped connection only costs one retried query, not the rest of
  // the batch.
  const db = { query: (sql, params) => _pgRetry(sql, params, 'ebr-ack-ftp') }

  let importedFileNames
  try {
    await ebrAckImport.ensureAckTable(db)
    importedFileNames = await ebrAckImport.getImportedFileNames(db)
  } catch (e) {
    return res.json({ ok: false, error: `Database lookup failed before contacting FTP: ${e.message}` })
  }

  // No pg connection held during this -- fetchNewAckFiles only talks to the
  // FTP server, for however long that takes.
  let downloaded, skippedAlreadyImported, errors
  try {
    ;({ downloaded, skippedAlreadyImported, errors } = await ebrFtp.fetchNewAckFiles(importedFileNames, cfg))
  } catch (e) {
    return res.json({ ok: false, error: `FTP fetch failed: ${e.message}` })
  }

  // Loaded ONCE for the whole batch (one SELECT) instead of once per row --
  // a prior run against 2466 real rows did one SELECT per row and got hit by
  // repeated transient Neon connection drops simply because it made 2466
  // round trips. Matching happens in-process against this map now; only the
  // per-matched-row INSERT/UPDATE calls still touch the DB.
  let skuMap
  try {
    skuMap = await ebrAckImport.loadTitleSkuMap(db)
  } catch (e) {
    return res.json({ ok: false, error: `Failed to load titles for matching: ${e.message}` })
  }

  const results = []
  let totalImported = 0, totalUnmatched = 0, totalFlagged = 0
  try {
    for (const f of downloaded) {
      const r = await ebrAckImport.importAckFile(db, f.localPath, f.fileName, { skuMap })
      results.push({ fileName: f.fileName, ...r })
      if (r.ok) {
        totalImported += r.imported
        totalUnmatched += r.unmatched
        totalFlagged += r.flagged
      }
    }
  } catch (e) {
    return res.json({
      ok: false,
      error: `Downloaded ${downloaded.length} file(s), imported ${results.length} before this failed: ${e.message}`,
      partialResults: results
    })
  }

  res.json({
    ok: true,
    filesFound: downloaded.length + skippedAlreadyImported.length,
    alreadyImported: skippedAlreadyImported.length,
    newFiles: downloaded.length,
    rowsImported: totalImported,
    rowsUnmatched: totalUnmatched,
    rowsFlagged: totalFlagged,
    files: results,
    downloadErrors: errors
  })
})

// ─── Filesystem routes ─────────────────────────────────────────────────────
// Shared by /api/fs/read-dir and /api/intake/scan-folders. Returns the same
// shape read-dir has always returned: [{name, isDirectory, path, size, ext}].
async function _readDirEntries(dirPath) {
  const items = await fs.promises.readdir(dirPath, { withFileTypes: true })
  const visible = items.filter(item => !item.name.startsWith('.'))
  const result = await Promise.all(visible.map(async item => {
    const fullPath = path.join(dirPath, item.name)
    let size = 0
    if (!item.isDirectory()) {
      try { size = (await fs.promises.stat(fullPath)).size } catch {}
    }
    return { name: item.name, isDirectory: item.isDirectory(), path: fullPath, size, ext: path.extname(item.name).toLowerCase() }
  }))
  result.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return result
}

app.post('/api/fs/read-dir', async (req, res) => {
  const dirPath = _safeRead(req.body.dirPath)
  if (!dirPath) return res.json({ error: 'Path not allowed' })
  try {
    // Was fs.readdirSync/statSync -- synchronous calls block Node's entire
    // event loop for every other request (all users, all routes) while they
    // run. dirPath here is frequently a Dropbox CloudStorage folder, where a
    // single directory listing is not guaranteed instant (placeholder/metadata
    // resolution), and the Intake browser calls this route many times in a
    // row per click (see scanStagingForClient in index.html) -- confirmed
    // root cause of "clicking a show takes ~10 seconds" (2026-10-13). Switched
    // to the async fs.promises API (same libuv threadpool, but non-blocking
    // for the rest of the server, and lets concurrent requests actually
    // overlap instead of queueing behind one blocking call). Return shape is
    // unchanged -- every existing caller keeps working as-is.
    res.json(await _readDirEntries(dirPath))
  } catch (e) { res.json({ error: e.message }) }
})

// One request instead of 1 + (lot folders) + (drop folders) -- confirmed via
// direct timing (2026-10-13) that the raw filesystem reads are fast (0.038s
// to list a 148-entry show folder on the real Dropbox mount) but the Intake
// browser was still firing one HTTP request per drop folder. Every one of
// those requests carries express-session's own per-request lookup against
// the Postgres session store, whose pool caps at 3 connections (see
// sessionPool max:3 above) -- 148 concurrent requests all contending for 3
// DB connections just to read the session is a real, confirmed queuing
// bottleneck, separate from and in addition to the filesystem cost. This
// route does the entire client-folder walk (lot folders -> drop folders ->
// each drop folder's file list) in one request, so only ONE session lookup
// and ONE HTTP round trip happens no matter how many folders a show has.
// Mirrors scanStagingForClient's traversal exactly (same isDropFolder regex,
// same lotFolder tagging, same result order) so the client-side rewrite can
// swap this in without changing what gets displayed.
const _isDropFolderName = name => /^[A-Z]\d{2}[a-zA-Z]/i.test(name)

app.post('/api/intake/scan-folders', async (req, res) => {
  const rootPath = _safeRead(req.body.rootPath)
  if (!rootPath) return res.json({ error: 'Path not allowed' })
  try {
    const rootEntries = await _readDirEntries(rootPath)
    const dirEntries = rootEntries.filter(e => e.isDirectory)

    // One sub-listing per non-drop ("lot") folder, all fired together.
    const subScans = await Promise.all(dirEntries.map(e =>
      _isDropFolderName(e.name) ? null : _readDirEntries(e.path).catch(() => [])
    ))

    let folders = []
    for (let i = 0; i < dirEntries.length; i++) {
      const e = dirEntries[i]
      if (_isDropFolderName(e.name)) {
        folders.push({ name: e.name, path: e.path, lotFolder: null })
      } else {
        const sub = subScans[i] || []
        for (const s of sub) {
          if (s.isDirectory && _isDropFolderName(s.name)) {
            folders.push({ name: s.name, path: s.path, lotFolder: e.name })
          }
        }
      }
    }

    // One file-listing per drop folder, all fired together.
    const fileLists = await Promise.all(folders.map(f => _readDirEntries(f.path).catch(() => [])))
    const result = folders.map((f, i) => ({ ...f, files: fileLists[i] }))

    res.json(result)
  } catch (e) { res.json({ error: e.message }) }
})

// Read BPM/key from audio file tags (same music-metadata library used by staging watcher)
app.post('/api/fs/audio-meta', async (req, res) => {
  const filePath = _safeRead(req.body.filePath)
  if (!filePath) return res.json(_DENIED)
  try {
    let mm = null
    try { mm = require('music-metadata') } catch { return res.json({ ok: false, error: 'music-metadata not installed' }) }
    const meta = await mm.parseFile(filePath, { skipCovers: true, duration: false })
    // common.bpm is populated by music-metadata when it finds a TBPM tag.
    // Some DAW exporters write TBPM as a native tag only — check native ID3 as fallback.
    let bpmRaw = meta.common.bpm
    if (!bpmRaw) {
      const natives = meta.native || {}
      for (const [, tags] of Object.entries(natives)) {
        const found = tags.find(t => t.id === 'TBPM' || t.id === 'BPM')
        if (found?.value) { bpmRaw = found.value; break }
      }
    }
    res.json({
      ok:  true,
      bpm: bpmRaw ? Math.round(parseFloat(bpmRaw)) : null,
      key: meta.common.key || null
    })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Check whether _FULL audio files are locally available or cloud-only (Dropbox SmartSync)
app.post('/api/fs/audio-status', async (req, res) => {
  const folderPath = _safeRead(req.body.folderPath)
  if (!folderPath) return res.json({ mp3: 'error', wav: 'error' })
  try {
    const names = await fs.promises.readdir(folderPath).catch(() => [])
    const checkFile = async (pattern) => {
      const name = names.find(n => new RegExp(pattern, 'i').test(n))
      if (!name) return 'missing'
      try {
        const stat = await fs.promises.stat(path.join(folderPath, name))
        if (stat.size === 0) return 'empty'
        // blocks===0 with size>0 means cloud-only placeholder (Dropbox SmartSync)
        if (stat.blocks === 0) return 'cloud'
        return 'local'
      } catch { return 'error' }
    }
    const [mp3, wav] = await Promise.all([checkFile('_FULL\\.mp3$'), checkFile('_FULL\\.wav$')])
    res.json({ mp3, wav })
  } catch (e) { res.json({ mp3: 'error', wav: 'error' }) }
})

app.post('/api/fs/path-exists', (req, res) => {
  const filePath = _safeRead(req.body.filePath)
  res.json(filePath ? fs.existsSync(filePath) : false)
})

app.post('/api/fs/read-file', (req, res) => {
  const filePath = _safeRead(req.body.filePath)
  if (!filePath) return res.json(null)
  try { res.json(fs.readFileSync(filePath, 'utf8')) }
  catch { res.json(null) }
})

app.post('/api/fs/write-file', (req, res) => {
  const filePath = _safeWrite(req.body.filePath)
  if (!filePath) return res.json(false)
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, req.body.content ?? '', 'utf8')
    res.json(true)
  } catch { res.json(false) }
})

app.post('/api/fs/folder-stats', (req, res) => {
  const dirPath = _safeRead(req.body.dirPath)
  if (!dirPath) return res.json({ audioCount: 0, totalCount: 0, folderCount: 0 })
  try {
    const audioExts = ['.wav', '.mp3', '.aiff', '.aif']
    let audioCount = 0, totalCount = 0, folderCount = 0
    const walk = (dir) => {
      const items = fs.readdirSync(dir, { withFileTypes: true })
      for (const item of items) {
        if (item.name.startsWith('.')) continue
        const full = path.join(dir, item.name)
        if (item.isDirectory()) { folderCount++; walk(full) }
        else { totalCount++; if (audioExts.includes(path.extname(item.name).toLowerCase())) audioCount++ }
      }
    }
    walk(dirPath)
    res.json({ audioCount, totalCount, folderCount })
  } catch { res.json({ audioCount: 0, totalCount: 0, folderCount: 0 }) }
})

// ─── Create lot with folder ────────────────────────────────────────────────
app.post('/api/lot/create', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  const { lotName, limit, projectId, clientName } = req.body
  if (!lotName) return res.json({ ok: false, error: 'Lot name required' })

  try {
    // Insert lot into database
    const result = await _pgRetry(
      `INSERT INTO lots (lot_name, lot_type, status, track_limit, project_id, client)
       VALUES ($1, 'client', 'active', $2, $3, $4) RETURNING lot_id`,
      [lotName, limit || null, projectId || null, clientName || null]
    )

    if (!result.rows.length) {
      return res.json({ ok: false, error: 'Failed to create lot' })
    }

    const lotId = result.rows[0].lot_id

    // Create folder in shipping directory
    let shippingBase = process.env.HAUS_SHIPPING
    let folderCreated = false
    let folderPath = null
    let folderError = null

    if (!shippingBase) {
      try {
        const cfgPath = path.join(os.homedir(), '.haus-workspace-cfg.json')
        console.log(`[lot/create] Checking config at: ${cfgPath}`)
        if (fs.existsSync(cfgPath)) {
          const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
          console.log(`[lot/create] Config loaded, hausjup: ${cfg.hausjup}`)
          if (cfg.hausjup) shippingBase = cfg.hausjup
        } else {
          console.warn(`[lot/create] Config file not found at ${cfgPath}`)
        }
      } catch (e) {
        console.warn('[lot/create] Could not read shipping path from config:', e.message)
        folderError = e.message
      }
    }

    if (shippingBase) {
      folderPath = path.join(shippingBase, lotName)
      console.log(`[lot/create] Creating folder at: ${folderPath}`)
      try {
        fs.mkdirSync(folderPath, { recursive: true })
        folderCreated = true
        console.log(`✅ [lot/create] Created lot folder: ${folderPath}`)
      } catch (e) {
        console.error(`❌ [lot/create] Could not create lot folder ${folderPath}:`, e.message)
        folderError = e.message
      }
    } else {
      console.warn('[lot/create] No shipping base path found')
      folderError = 'No shipping path configured'
    }

    res.json({ ok: true, lotId, folderCreated, folderPath, folderError })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// ─── Download lot WAV files for AVID ───────────────────────────────────────
app.post('/api/lot/download-avid-wavs', async (req, res) => {
  const { lotId, lotName, safeName, shippingBase: clientBase } = req.body
  try {
    // Get lot details from DB
    const lotRows = await _pgRetry('SELECT * FROM lots WHERE lot_id = $1', [lotId])
    const lot = lotRows?.rows?.[0]
    if (!lot) return res.json({ ok: false, error: 'Lot not found' })

    // Create AVID folder in user's Downloads
    const avidDir = path.resolve(path.join(os.homedir(), 'Downloads', `AVID_${safeName}`))
    if (!fs.existsSync(avidDir)) fs.mkdirSync(avidDir, { recursive: true })

    // Find lot folder in shipping directory.
    // Order matters: the APP's own configured path wins, because that is where
    // intake actually wrote the files. HAUS_SHIPPING and the cfg file are only
    // fallbacks -- both lagged behind the move from Dropbox to Downloads.
    let shippingBase = (typeof clientBase === 'string' && clientBase.startsWith('/') && fs.existsSync(clientBase))
      ? clientBase
      : process.env.HAUS_SHIPPING

    if (!shippingBase) {
      try {
        const cfgPath = path.join(os.homedir(), '.haus-workspace-cfg.json')
        if (fs.existsSync(cfgPath)) {
          const cfgData = fs.readFileSync(cfgPath, 'utf8')
          const cfg = JSON.parse(cfgData)
          if (cfg.hausjup) shippingBase = cfg.hausjup
        }
      } catch (e) {
        console.warn('Could not read config for shipping path:', e.message)
      }
    }

    if (!shippingBase) {
      return res.json({ ok: false, error: 'Shipping path not configured. Set HAUS_SHIPPING env var or configure in app settings.' })
    }

    const lotFolder = path.resolve(path.join(shippingBase, lotName))
    console.log('[AVID] Looking for lot folder:', lotFolder)

    if (!fs.existsSync(lotFolder)) {
      // Name drift between lots.lot_name and the folder on disk is common, so say
      // exactly what was looked for and what is actually there.
      let siblings = []
      try { siblings = fs.readdirSync(shippingBase).filter(n => !n.startsWith('.')).slice(0, 40) } catch (e) {}
      return res.json({ ok: false, error: `Lot folder not found.\n\nLooked for: ${lotFolder}\nShipping path: ${shippingBase}\n\nFolders there: ${siblings.join(', ') || '(none)'}` })
    }

    // Recursively find all WAV files and copy them
    let wavCount = 0
    const copyWavs = (srcDir) => {
      try {
        const items = fs.readdirSync(srcDir, { withFileTypes: true })
        for (const item of items) {
          if (item.name.startsWith('.')) continue
          const srcPath = path.join(srcDir, item.name)
          if (item.isDirectory()) {
            copyWavs(srcPath)
          } else if (item.name.toLowerCase().endsWith('.wav')) {
            const destPath = path.join(avidDir, item.name)
            fs.copyFileSync(srcPath, destPath)
            wavCount++
          }
        }
      } catch (e) {
        console.error('Error copying WAVs:', e.message)
      }
    }

    copyWavs(lotFolder)
    res.json({ ok: true, count: wavCount, folder: avidDir })
  } catch (e) {
    console.error('AVID download error:', e)
    res.json({ ok: false, error: e.message })
  }
})

// ─── Shell routes ──────────────────────────────────────────────────────────
// ⚠️ SECURITY: /api/shell/exec moved to authenticated-only (removed from PUBLIC_ROUTES)
// Arbitrary shell execution is dangerous, even for authenticated users
// ── shell/exec guard ────────────────────────────────────────────────────────
// Two layers, deliberately different in strength.
//
// DENY is enforced now. These are shapes no ATMOSPHERE call site produces and
// that no intake task needs. This is the layer that would have refused the
// `rm -rf` typed into this endpoint.
//
// ALLOW is log-only until we have seen a clean day of real intake traffic.
// Every call site in index.html begins with a literal binary and the full set
// is known (see SHELL_ALLOW), but a refusing allowlist that is wrong by one
// entry stops intake dead, so it reports first and refuses later. Flip it by
// setting SHELL_EXEC_ENFORCE_ALLOW=1 in .env.
//
// NOT SOLVED by either layer: call sites interpolate folder paths into shell
// strings without escaping, and the legitimate commands themselves use | && ;
// and redirects, so metacharacters cannot be blocked. A folder named with a
// quote and a semicolon can still inject. The real fix is argv arrays at all
// 51 call sites in index.html.
const SHELL_ALLOW = new Set([
  'find', 'test', 'mkdir', 'mv', 'cp', 'rmdir', 'rm',
  'stat', 'which', 'bash', 'perl', 'python3', 'open', 'echo',
])
const SHELL_DENY = [
  [/(^|[\s;&|(])rm\s+(-\w*\s+)*-\w*[rR]/, 'recursive rm'],
  [/(^|[\s;&|(])sudo(\s|$)/,              'sudo'],
  [/(^|[\s;&|(])(curl|wget|nc|ncat)(\s|$)/, 'network fetch'],
  [/(^|[\s;&|(])(chmod|chown|chflags)(\s|$)/, 'permission change'],
  [/(^|[\s;&|(])(dd|mkfs|diskutil|fdisk)(\s|$)/, 'disk tool'],
  [/(^|[\s;&|(])(launchctl|systemctl|kextload)(\s|$)/, 'service control'],
  [/(^|[\s;&|(])(shutdown|reboot|halt)(\s|$)/, 'power control'],
  [/>\s*\/dev\/(disk|rdisk)/,             'raw device write'],
  [/:\s*\(\s*\)\s*\{/,                    'fork bomb'],
  [/(^|[\s;&|(])(killall|pkill)\s+-9/,    'force kill'],
]
function _shellLeadBin (cmd) {
  // First bare word, ignoring VAR=x prefixes and leading quotes/parens.
  const m = String(cmd).replace(/^[\s(]*/, '').match(/^"?([^\s"']+)"?/)
  if (!m) return null
  let bin = m[1]
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(bin)) return null   // env-prefixed: not allowlisted
  if (bin.includes('/')) bin = bin.split('/').pop()        // /usr/local/bin/ffmpeg -> ffmpeg
  return bin
}
function shellExecGuard (cmd, who) {
  if (typeof cmd !== 'string' || !cmd.trim()) {
    return { ok: false, reason: 'empty command' }
  }
  for (const [re, label] of SHELL_DENY) {
    if (re.test(cmd)) {
      console.error(`[security] shell/exec REFUSED (${label}) from ${who}: ${cmd}`)
      return { ok: false, reason: `refused: ${label} is not permitted through this endpoint` }
    }
  }
  const bin = _shellLeadBin(cmd)
  const allowed = bin && (SHELL_ALLOW.has(bin) || /^ff(mpeg|probe)$/.test(bin))
  if (!allowed) {
    if (process.env.SHELL_EXEC_ENFORCE_ALLOW === '1') {
      console.error(`[security] shell/exec REFUSED (not allowlisted: ${bin}) from ${who}: ${cmd}`)
      return { ok: false, reason: `refused: "${bin}" is not on the permitted command list` }
    }
    console.warn(`[security] shell/exec WOULD-REFUSE (not allowlisted: ${bin}) from ${who}: ${cmd}`)
  }
  return { ok: true }
}

app.post('/api/shell/exec', (req, res) => {
  const { cmd, cwd } = req.body
  const who = req.session?.user?.username || 'unknown'
  const verdict = shellExecGuard(cmd, who)
  if (!verdict.ok) {
    return res.status(403).json({ err: verdict.reason, stdout: '', stderr: '' })
  }
  console.warn(`[security] shell/exec by ${who}: ${String(cmd).slice(0, 200)}`)
  exec(cmd, { cwd: cwd || os.homedir(), maxBuffer: 1024 * 1024 * 20 }, (err, stdout, stderr) => {
    res.json({ err: err?.message || null, stdout: stdout || '', stderr: stderr || '' })
  })
})

app.get('/api/shell/home-dir', (req, res) => {
  res.json(os.homedir())
})

app.get('/api/shell/app-path', (req, res) => {
  res.json(__dirname)
})

app.post('/api/shell/open-external', (req, res) => {
  const { url } = req.body
  // On macOS server, open in default browser
  exec(`open "${url}"`)
  res.json({ ok: true })
})

app.post('/api/shell/show-in-finder', (req, res) => {
  const { filePath } = req.body
  exec(`open -R "${filePath}"`)
  res.json({ ok: true })
})

// Folder picker — returns null in web mode (UI falls back to text input)
app.get('/api/shell/show-folder-picker', (req, res) => {
  res.json(null)
})

// ─── Server-side canonical paths ───────────────────────────────────────────
// Stores shared folder paths so all users inherit them without local config.
// 'pgConn' was in this list, and GET /api/cfg/server-paths is read before login —
// so the database connection string was handed to anyone who asked. The server gets
// its connection from DATABASE_URL now and the browser never needs one.
const SERVER_PATH_KEYS = ['hausjup', 'staging', 'intake', 'finish', 'gmail']

app.get('/api/cfg/server-paths', (req, res) => {
  const cfgPath = path.join(os.homedir(), '.haus-workspace-cfg.json')
  let cfg = {}
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) } catch {}
  const paths = {}
  for (const k of SERVER_PATH_KEYS) if (cfg[k]) paths[k] = cfg[k]
  res.json(paths)
})

app.post('/api/cfg/server-paths', (req, res) => {
  const cfgPath = path.join(os.homedir(), '.haus-workspace-cfg.json')
  let cfg = {}
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) } catch {}
  for (const k of SERVER_PATH_KEYS) {
    if (req.body[k] !== undefined) cfg[k] = req.body[k]
  }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2))
  // A second app.post('/api/cfg/server-paths') was registered later in this file to
  // restart the staging watcher on a path change. Express matches the first route,
  // so that hook never ran and the watcher kept watching the old folder. Folded in here.
  res.on('finish', () => { if (pgPool) startStagingWatcher(pgPool).catch(() => {}) })
  res.json({ ok: true })
})

// ─── Audio streaming ───────────────────────────────────────────────────────
// GET /api/audio/stream?path=/absolute/path/to/file.wav
// Supports range requests so HTML5 <audio> seeking works
app.get('/api/audio/stream', async (req, res) => {
  console.log('[audio/stream] HIT', new Date().toISOString())
  // Accept hex-encoded path (?h=...) or legacy plain path (?path=...)
  let filePath = req.query.path
  if (req.query.h) {
    try { filePath = Buffer.from(req.query.h, 'hex').toString('utf8') } catch {}
  }
  if (!filePath) return res.status(400).json({ error: 'No path', receivedQuery: req.query })
  filePath = _safeRead(filePath)
  if (!filePath) return res.status(403).json({ error: 'Path not allowed' })
  let stat
  try { stat = await fs.promises.stat(filePath) } catch { return res.status(404).json({ error: 'File not found' }) }

  const ext   = path.extname(filePath).toLowerCase()
  const isAif = ext === '.aiff' || ext === '.aif'
  const mime  = ext === '.mp3' ? 'audio/mpeg' : 'audio/wav'
  const total = stat.size

  // Tell Cloudflare/nginx not to buffer or cache — stream directly to client
  res.setHeader('X-Accel-Buffering', 'no')
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('CF-Cache-Status', 'BYPASS')

  // AIF/AIFF: Chromium can't decode natively — pipe through ffmpeg → WAV on the fly
  if (isAif) {
    const ffmpegBin = ['/opt/homebrew/bin/ffmpeg','/usr/local/bin/ffmpeg','/usr/bin/ffmpeg'].find(p => { try { return fs.existsSync(p) } catch { return false } }) || 'ffmpeg'
    console.log(`[audio/stream] AIF→WAV via ${ffmpegBin}: ${filePath}`)
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Transfer-Encoding': 'chunked' })
    const ff = spawn(ffmpegBin, ['-y', '-i', filePath, '-f', 'wav', '-acodec', 'pcm_s16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] })
    ff.stdout.pipe(res)
    ff.stderr.on('data', d => console.log('[ffmpeg]', d.toString().trim()))
    ff.on('error', err => { console.error('[audio/stream] ffmpeg spawn error:', err.message); if (!res.writableEnded) res.end() })
    ff.on('close', code => { if (code !== 0) console.warn('[audio/stream] ffmpeg exited', code); if (!res.writableEnded) res.end() })
    req.on('close', () => { try { ff.kill() } catch {} })
    return
  }

  const range = req.headers.range
  try {
    if (range) {
      const [startStr, endStr] = range.replace(/bytes=/, '').split('-')
      const start = parseInt(startStr, 10) || 0
      const end   = endStr ? parseInt(endStr, 10) : total - 1
      res.writeHead(206, {
        'Content-Range':  `bytes ${start}-${end}/${total}`,
        'Accept-Ranges':  'bytes',
        'Content-Length': end - start + 1,
        'Content-Type':   mime
      })
      const stream = fs.createReadStream(filePath, { start, end })
      stream.on('error', err => { console.error('[audio/stream] range error:', err.message); if (!res.writableEnded) res.end() })
      req.on('close', () => stream.destroy())
      stream.pipe(res)
    } else {
      res.writeHead(200, { 'Content-Length': total, 'Content-Type': mime, 'Accept-Ranges': 'bytes' })
      const stream = fs.createReadStream(filePath)
      stream.on('error', err => { console.error('[audio/stream] error:', err.message); if (!res.writableEnded) res.end() })
      req.on('close', () => stream.destroy())
      stream.pipe(res)
    }
  } catch (e) {
    console.error('[audio/stream] unexpected error:', e.message)
    if (!res.headersSent) res.status(500).json({ error: e.message })
    else res.end()
  }
})

// ─── AppleScript route ─────────────────────────────────────────────────────
// ⚠️ SECURITY: /api/applescript moved to authenticated-only (removed from PUBLIC_ROUTES)
// Arbitrary AppleScript execution grants control over macOS — Daylite integration, etc.
// ── AppleScript guard ───────────────────────────────────────────────────────
// Every caller in index.html is a READ-ONLY Daylite query: loadDayliteToday,
// loadDayliteSchedule, loadDayliteContacts, and a version check. They read
// appointments, tasks and people. Not one of them writes anything.
//
// So unlike shell/exec, this endpoint can be genuinely constrained: the script
// must address Daylite and nothing else, and must not contain a verb that
// escapes AppleScript or mutates data. Enforced from the start -- there is no
// log-only phase, because the permitted surface here is four known scripts
// rather than 51 call sites of varying shape.
//
// `set` cannot be banned: the real scripts use `set output to ""` throughout.
// The escape hatches are banned instead, which is what actually matters --
// `do shell script` is the one that turns this into shell/exec with no guard.
const APPLESCRIPT_DENY = [
  [/\bdo\s+shell\s+script\b/i,   'do shell script'],
  [/\brun\s+script\b/i,          'run script'],
  [/\bload\s+script\b/i,         'load script'],
  [/\bopen\s+location\b/i,       'open location'],
  [/\bmount\s+volume\b/i,        'mount volume'],
  [/\bsystem\s+events\b/i,       'System Events'],
  [/\bkeystroke\b|\bkey\s+code\b/i, 'synthetic keystrokes'],
  [/\bmake\s+new\b/i,            'make new'],
  [/\bdelete\b/i,                'delete'],
  [/\bduplicate\b/i,             'duplicate'],
  [/\b(quit|restart|shut\s+down|log\s+out|sleep)\b/i, 'power/quit verb'],
  [/\badministrator\s+privileges\b/i, 'privilege escalation'],
]
function applescriptGuard (script, who) {
  if (typeof script !== 'string' || !script.trim()) {
    return { ok: false, reason: 'empty script' }
  }
  const body = script.trim()

  // Must address Daylite, and ONLY Daylite. A second `tell application` is how
  // you would pivot to Finder or Terminal from inside an otherwise innocent script.
  const tells = body.match(/tell\s+application\s+"([^"]+)"/gi) || []
  const nonDaylite = tells.filter(t => !/"Daylite"\s*$/i.test(t))
  if (!tells.length || nonDaylite.length) {
    console.error(`[security] applescript REFUSED (targets ${nonDaylite.join(', ') || 'no application'}) from ${who}: ${body.slice(0, 200)}`)
    return { ok: false, reason: 'refused: this endpoint only addresses Daylite' }
  }
  for (const [re, label] of APPLESCRIPT_DENY) {
    if (re.test(body)) {
      console.error(`[security] applescript REFUSED (${label}) from ${who}: ${body.slice(0, 200)}`)
      return { ok: false, reason: `refused: "${label}" is not permitted through this endpoint` }
    }
  }
  return { ok: true }
}

app.post('/api/applescript', (req, res) => {
  const { script } = req.body
  const who = req.session?.user?.username || 'unknown'
  // Daylite is not in use and may never be (Erik, 2026-09-09). An endpoint that
  // executes AppleScript is the widest hole in this app, so while nothing needs
  // it, it is OFF -- not merely guarded. Set DAYLITE_ENABLED=1 in .env to turn it
  // back on; the guard below then applies. The callers in index.html degrade on
  // their own (they render a "Daylite not running" row), so this breaks nothing.
  if (process.env.DAYLITE_ENABLED !== '1') {
    console.warn(`[security] applescript DISABLED (Daylite not in use), called by ${who}`)
    return res.status(403).json({ error: 'AppleScript execution is disabled (Daylite is not in use)' })
  }
  const verdict = applescriptGuard(script, who)
  if (!verdict.ok) return res.status(403).json({ error: verdict.reason })
  console.warn(`[security] applescript by ${who}: ${String(script).trim().slice(0, 120).replace(/\s+/g, ' ')}`)
  const tmpFile = path.join(os.tmpdir(), `haus_as_${Date.now()}.applescript`)
  try {
    fs.writeFileSync(tmpFile, script, 'utf8')
    exec(`osascript "${tmpFile}"`, { timeout: 15000 }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmpFile) } catch {}
      if (err) res.json({ error: err.message, stderr: stderr || '' })
      else     res.json({ result: stdout.trim() })
    })
  } catch (e) { res.json({ error: e.message }) }
})


// GET /api/fm/import-metadata
//   ?dryRun=1 (DEFAULT) report only | ?dryRun=0 write | ?file=fm_mmw_flat.tsv
//
// Recovers mmw / ksl / description from the FileMaker export. The migration
// never carried these columns: as of 2026-09-10 only 318 of 32,738 titles had
// an mmw, and every one of those was created by the NEW intake (June 2026
// onward). FileMaker would not mint a SKU with an untouched field, so the data
// exists there -- this is a RECOVERY, not a re-typing job.
//
// File format: one record per line, TAB separated, header row
//   sku_root <TAB> mmw <TAB> ksl <TAB> description
// In-field line breaks are escaped as literal \n (FileMaker uses VT 0x0B).
//
// NEVER OVERWRITES. Only fills a column that is currently NULL or ''. Anything
// a person has typed since the migration stays untouched.
// Matching is case-insensitive on sku_root: the export carries case variants
// (R19C0011, T73A0063) that an exact match would silently drop.
app.get('/api/fm/import-metadata', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.query.dryRun !== '0'
  const file   = path.join(__dirname, (req.query.file || 'fm_mmw_flat.tsv').replace(/[\/\\]/g, ''))
  try {
    if (!fs.existsSync(file)) return res.json({ ok: false, error: `not found: ${file}` })
    const unesc = v => String(v || '').replace(/\\n/g, '\n').replace(/\\\\/g, '\\').trim()
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    const recs = new Map()
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue
      const [sku, mmw, ksl, desc] = lines[i].split('\t')
      if (!sku) continue
      recs.set(sku.trim().toLowerCase(), { sku: sku.trim(), mmw: unesc(mmw), ksl: unesc(ksl), desc: unesc(desc) })
    }

    // What the database is currently missing.
    const live = (await _pgRetry(
      `SELECT sku_root,
              (mmw IS NULL OR mmw='')                 AS need_mmw,
              (ksl_ids IS NULL OR ksl_ids='')         AS need_ksl,
              (description IS NULL OR description='') AS need_desc
         FROM titles`, [], 'fm-import live')).rows

    const upd = { mmw: [], ksl: [], desc: [] }
    let matched = 0
    for (const t of live) {
      const r = recs.get(String(t.sku_root).toLowerCase())
      if (!r) continue
      matched++
      if (t.need_mmw  && r.mmw)  upd.mmw.push([t.sku_root, r.mmw])
      if (t.need_ksl  && r.ksl)  upd.ksl.push([t.sku_root, r.ksl])
      if (t.need_desc && r.desc) upd.desc.push([t.sku_root, r.desc])
    }

    const written = { mmw: 0, ksl: 0, desc: 0 }
    if (!dryRun) {
      const COLS = { mmw: 'mmw', ksl: 'ksl_ids', desc: 'description' }
      for (const k of ['desc', 'mmw', 'ksl']) {           // description first: most important
        const rows = upd[k], col = COLS[k]
        for (let i = 0; i < rows.length; i += 500) {
          const b = rows.slice(i, i + 500)
          const r = await _pgRetry(
            `UPDATE titles t SET ${col} = v.val, updated_at = now()
               FROM unnest($1::text[], $2::text[]) AS v(sku, val)
              WHERE t.sku_root = v.sku AND (t.${col} IS NULL OR t.${col} = '')`,
            [b.map(x => x[0]), b.map(x => x[1])], `fm-import ${k} ${i}`)
          written[k] += r.rowCount || 0
        }
      }
    }

    res.json({ ok: true, dryRun, file: path.basename(file),
      exportRecords: recs.size, catalogueRows: live.length, matchedBySku: matched,
      unmatchedInCatalogue: live.length - matched,
      wouldFill: { description: upd.desc.length, mmw: upd.mmw.length, ksl: upd.ksl.length },
      written,
      sample: upd.desc.slice(0, 3).map(([s, v]) => ({ sku_root: s, description: v.slice(0, 120) })) })
  } catch (e) {
    console.error('[fm-import]', e)
    res.json({ ok: false, error: e.message })
  }
})


// GET /api/audio/detect?key=<b2 key>   (or ?path=<local absolute path>)
// Returns { ok, bpm, key } using scripts/detect_key.sh — the SAME analyzer the
// Intake and Finish Queue screens already use.
//
// Why this exists: the Finish Queue detects BPM+key by handing
// runDetectScript() a LOCAL file path. Once its worklist comes from the
// database rather than a folder scan, most songs have no local copy at all —
// they live only in B2. This fetches the object to a temp file, runs the same
// script, and deletes the temp file. Nothing about the analyzer changes.
//
// Fetches at most FETCH_CAP bytes: tempo and key detection need the opening of
// the track, not all of a 30 MB wav, and the range fix makes a partial fetch
// cheap. A truncated wav still decodes -- the header declares the full length
// but readers stop at EOF.
app.get('/api/audio/detect', async (req, res) => {
  const localPath = req.query.path
  const key = req.query.key
  if (!localPath && !key) return res.json({ ok: false, error: 'need ?key= or ?path=' })

  const script = path.join(__dirname, 'scripts', 'detect_key.sh')
  if (!fs.existsSync(script)) return res.json({ ok: false, error: 'scripts/detect_key.sh missing' })

  const FETCH_CAP = 12 * 1024 * 1024
  let tmp = null
  try {
    let target = localPath
    if (!target) {
      if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
      const downloadHost = b2Auth.downloadUrl.replace(/^https?:\/\//, '')
      const urlPath = `/file/haus-music/${key.split('/').map(s => encodeURIComponent(s)).join('/')}`
      const buf = await new Promise((resolve, reject) => {
        const rq = https.request({ hostname: downloadHost, path: urlPath, method: 'GET',
          headers: { 'Authorization': b2Auth.authorizationToken, 'Range': `bytes=0-${FETCH_CAP - 1}` } }, r => {
          if (r.statusCode !== 200 && r.statusCode !== 206) { r.resume(); return reject(new Error(`B2 ${r.statusCode}`)) }
          const cs = []; r.on('data', c => cs.push(c)); r.on('end', () => resolve(Buffer.concat(cs))); r.on('error', reject)
        })
        rq.on('error', reject); rq.end()
      })
      if (buf.length < 1024) return res.json({ ok: false, error: `stub or empty (${buf.length} bytes)` })
      const ext = (key.match(/\.([a-z0-9]+)$/i) || [, 'wav'])[1]
      tmp = path.join(os.tmpdir(), `haus_detect_${Date.now()}.${ext}`)
      fs.writeFileSync(tmp, buf)
      target = tmp
    }

    const out = await new Promise(resolve => {
      exec(`bash '${script.replace(/'/g, "'\\''")}' '${String(target).replace(/'/g, "'\\''")}'`,
        { timeout: 90000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
          resolve({ err: err?.message || null, stdout: stdout || '', stderr: stderr || '' })
        })
    })
    if (!out.stdout.trim()) {
      return res.json({ ok: false, error: out.err || out.stderr?.slice(0, 200) || 'analyzer produced no output' })
    }
    let parsed = null
    try { parsed = JSON.parse(out.stdout.trim()) } catch { /* fall through */ }
    if (!parsed) return res.json({ ok: false, error: 'unparseable analyzer output', raw: out.stdout.slice(0, 200) })
    if (parsed.error) return res.json({ ok: false, error: parsed.error })

    // detect_key.py nulls bpm itself when confidence is below its threshold, so a
    // null here means "the analyzer would not commit", not "it failed". Pass the
    // confidence through: a sting or a one-shot has no tempo to find, and a
    // human should see that rather than inherit a confident wrong number.
    res.json({ ok: true,
               bpm: parsed.bpm ?? null,
               bpm_confidence: parsed.bpm_confidence ?? null,
               key: parsed.key ?? null,
               source: localPath ? 'local' : 'b2', derived: true })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  } finally {
    if (tmp) { try { fs.unlinkSync(tmp) } catch {} }
  }
})

// ─── FileMaker routes ──────────────────────────────────────────────────────
app.post('/api/fm/login', async (req, res) => {
  const { host, database, user, pass } = req.body
  try {
    const r = await fmHttp({ method: 'POST', host,
      urlPath: `/fmi/data/v1/databases/${encodeURIComponent(database)}/sessions`,
      body: {}, user, pass })
    if (r.status === 200 && r.body?.response?.token) {
      fmSessions[database] = { token: r.body.response.token, host }
      res.json({ ok: true, token: r.body.response.token })
    } else {
      res.json({ ok: false, error: r.body?.messages?.[0]?.message || `HTTP ${r.status}` })
    }
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/fm/query', async (req, res) => {
  const { database, layout, query, options = {} } = req.body
  const session = fmSessions[database]
  if (!session) return res.json({ ok: false, error: 'Not logged in — connect in Settings → FileMaker.' })
  try {
    const { limit = 200, offset = 1, sort } = options
    let urlPath, method, body
    if (query && Object.keys(query).length > 0) {
      method  = 'POST'
      urlPath = `/fmi/data/v1/databases/${encodeURIComponent(database)}/layouts/${encodeURIComponent(layout)}/_find`
      body    = { query: Array.isArray(query) ? query : [query], limit, offset }
      if (sort) body.sort = sort
    } else {
      method  = 'GET'
      const p = new URLSearchParams({ _limit: limit, _offset: offset })
      if (sort) p.set('_sort', JSON.stringify(sort))
      urlPath = `/fmi/data/v1/databases/${encodeURIComponent(database)}/layouts/${encodeURIComponent(layout)}/records?${p}`
    }
    const r = await fmHttp({ method, host: session.host, urlPath, body, token: session.token })
    if (r.status === 200) return res.json({ ok: true, records: r.body?.response?.data || [], total: r.body?.response?.totalRecordCount || 0 })
    if (r.status === 401) { delete fmSessions[database]; return res.json({ ok: false, error: 'Session expired — reconnect in Settings.' }) }
    if (r.body?.messages?.[0]?.code === '401') return res.json({ ok: true, records: [], total: 0 })
    res.json({ ok: false, error: r.body?.messages?.[0]?.message || `HTTP ${r.status}` })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/fm/logout', async (req, res) => {
  const { database } = req.body
  const session = fmSessions[database]
  if (!session) return res.json({ ok: true })
  try {
    await fmHttp({ method: 'DELETE', host: session.host,
      urlPath: `/fmi/data/v1/databases/${encodeURIComponent(database)}/sessions/${session.token}`,
      token: session.token })
  } catch {}
  delete fmSessions[database]
  res.json({ ok: true })
})

app.post('/api/fm/databases', async (req, res) => {
  const { host, user, pass } = req.body
  try {
    const r = await fmHttp({ method: 'GET', host, urlPath: '/fmi/data/v1/databases', user, pass })
    if (r.status === 200) return res.json({ ok: true, databases: r.body?.response?.databases || [] })
    res.json({ ok: false, error: r.body?.messages?.[0]?.message || `HTTP ${r.status}` })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// GET /api/b2/stream?key=path/in/bucket
// Downloads the entire B2 file into memory first, then serves it with full
// Range request support. Buffering avoids Cloudflare tunnel truncation of
// long-running streaming responses.
// Fetch the .wav sibling of an mp3 key from B2. The player picks `mp3 || wav`, so a
// missing OR stubbed mp3 kills a song whose wav is perfect. Same key, different
// extension: derived, not guessed. Returns a Buffer, or null.
// One GET against B2, optionally for a byte range. Returns {status, headers, body}.
// The body is BUFFERED on purpose: piping B2 straight through gets truncated by
// the Cloudflare tunnel on long responses, which is why this endpoint buffered in
// the first place. Forwarding the Range means we now buffer only the bytes the
// player actually asked for instead of the whole object.
// 2026-10-03: _b2Request (used by uploads/listings) already retries once on a
// 401 and re-authorizes (2026-09-25 fix), but this GET path -- the one every
// audio playback request goes through -- was a separate, simpler
// implementation that never got that treatment. Erik hit this directly:
// Fishing Pole (S87g0012) has a correct, real b2_key, confirmed byte-for-byte
// against B2's own listing, yet wouldn't play -- the server log showed a
// plain `B2 returned 401 {"code":"expired_auth_token"}` on the exact right
// path. Nothing wrong with the data; the token had just expired and nothing
// on this code path knew to retry. Same guarded single-retry pattern as
// _b2Request, so playback self-heals the same way uploads already do.
function _b2Get (urlPath, downloadHost, range, _retriedAfterReauth = false) {
  return new Promise((resolve, reject) => {
    const headers = { 'Authorization': b2Auth.authorizationToken }
    if (range) headers['Range'] = range
    const rq = https.request({ hostname: downloadHost, path: urlPath, method: 'GET', headers }, r => {
      const status = r.statusCode
      if (status === 401 && !_retriedAfterReauth) {
        r.resume() // discard B2's error body -- we're retrying, not reporting it
        console.warn('[b2/stream] got 401 on GET -- token likely expired (~24h TTL), re-authorizing...')
        _b2Authorize().then(reauthed => {
          if (reauthed && b2Auth?.authorizationToken) {
            const newHost = b2Auth.downloadUrl.replace(/^https?:\/\//, '')
            resolve(_b2Get(urlPath, newHost, range, true))
          } else {
            console.error('[b2/stream] re-authorization failed -- returning the original 401')
            reject(Object.assign(new Error('B2 returned 401 (re-auth failed)'), { status: 401 }))
          }
        }).catch(reject)
        return
      }
      if (status !== 200 && status !== 206) {
        let body = ''
        r.on('data', d => body += d)
        r.on('end', () => reject(Object.assign(new Error(`B2 returned ${status}`), { status, detail: body.slice(0, 200) })))
        return
      }
      const cs = []
      r.on('data', c => cs.push(c))
      r.on('end', () => resolve({ status, headers: r.headers, body: Buffer.concat(cs) }))
      r.on('error', reject)
    })
    rq.on('error', reject)
    rq.end()
  })
}

// Total object size from a B2 response: Content-Range "bytes a-b/TOTAL" on a 206,
// Content-Length on a 200. Returns null if neither is parseable.
function _b2TotalSize (h) {
  const cr = h['content-range']
  if (cr) { const m = /\/(\d+)\s*$/.exec(cr); if (m) return parseInt(m[1], 10) }
  if (h['content-length']) return parseInt(h['content-length'], 10)
  return null
}

async function _b2WavSibling(key, downloadHost) {
  if (!/\.mp3$/i.test(key)) return null
  const wavKey = key.replace(/\.mp3$/i, '.wav')
  const wavPath = `/file/haus-music/${wavKey.split('/').map(x => encodeURIComponent(x)).join('/')}`
  try {
    // Delegate to _b2Get instead of a second raw https.request -- this was the
    // OTHER code path that hit an un-retried 401 in Erik's Fishing Pole log
    // ("wav sibling unavailable: wav sibling HTTP 401"). _b2Get now retries
    // once on 401, so this gets that fix for free instead of duplicating it.
    const { body: buf } = await _b2Get(wavPath, downloadHost, null)
    if (buf.length < 1000) { console.log(`[b2/stream] wav sibling is only ${buf.length} bytes`); return null }
    console.log(`[b2/stream] serving wav sibling ${wavKey} (${buf.length} bytes)`)
    return buf
  } catch (e) { console.log(`[b2/stream] wav sibling unavailable: ${e.message}`); return null }
}

app.get('/api/b2/stream', async (req, res) => {
  if (!b2Auth) return res.status(503).json({ error: 'B2 not authorized' })
  const key = req.query.key
  if (!key) return res.status(400).json({ error: 'Missing key' })

  const downloadHost = b2Auth.downloadUrl.replace(/^https?:\/\//, '')
  const encodedKey = key.split('/').map(s => encodeURIComponent(s)).join('/')
  const urlPath = `/file/haus-music/${encodedKey}`

  const ext  = path.extname(key).toLowerCase()
  const mime = ext === '.mp3' ? 'audio/mpeg' : ext === '.aiff' || ext === '.aif' ? 'audio/aiff' : 'audio/wav'

  const clientRange = req.headers.range
  console.log(`[b2/stream] ${clientRange ? 'range ' + clientRange : 'full'} host:${downloadHost} path:${urlPath}`)

  try {
    // Ask B2 for exactly what the player asked for. With no Range we still probe
    // the first KB rather than pulling the whole object, because all we need up
    // front is the total size and enough bytes to tell a stub from real audio.
    const first = await _b2Get(urlPath, downloadHost, clientRange || 'bytes=0-1023')
    const totalSize = _b2TotalSize(first.headers)
    console.log(`[b2/stream] B2 ${first.status}, got ${first.body.length} of ${totalSize} bytes`)

    // Stub files are under 1000 bytes, so the probe above already holds the whole
    // thing -- the stub branch below still sees a complete body, as it always did.
    let buf   = first.body
    let total = totalSize == null ? first.body.length : totalSize

    // `first.body.length < total` matters: if B2 ever ignores the Range and answers
    // 200 with the whole object, we already have it and must not fetch it twice.
    if (total >= 1000 && !clientRange && first.body.length < total) {
      // Real audio and the player wants the lot: this is the one unavoidable full
      // download. Seeks after it are served from ranges, and the ETag below lets
      // the browser skip re-asking entirely.
      const whole = await _b2Get(urlPath, downloadHost, null)
      buf = whole.body; total = whole.body.length
      console.log(`[b2/stream] downloaded ${total} bytes (full), serving`)
    }

    // The global no-cache middleware (see "Disable caching for all files" near the
    // top) exists so index.html edits are always picked up. Audio is immutable and
    // large, so this ONE endpoint opts out. Cache-Control alone would win by spec --
    // Pragma and Expires are HTTP/1.0 and only apply when Cache-Control is absent --
    // but three contradictory directives on one response is how caching bugs hide,
    // so drop the other two rather than rely on precedence.
    res.removeHeader('Pragma')
    res.removeHeader('Expires')

    // Let the browser reuse what it already has instead of re-fetching on every
    // seek. B2 gives us a content hash, so the ETag is derived, not invented.
    const sha = first.headers['x-bz-content-sha1']
    if (sha && total >= 1000) {
      const etag = '"' + String(sha).replace(/^unverified:/, '') + '"'
      if (req.headers['if-none-match'] === etag) {
        console.log('[b2/stream] 304 not modified')
        return res.status(304).end()
      }
      res.setHeader('ETag', etag)
    }

    // Detect stub files: B2 contains a local path instead of real audio data.
    if (total < 1000) {
      // FIRST: try the same key with a .wav extension. The player prefers the mp3
      // (chosen = mp3 || wav), so a stubbed mp3 kills playback even when the wav
      // beside it in B2 is perfectly good -- which is exactly the state the
      // CORRECTIONS restore leaves a song in, since composers send wavs only.
      // Same key, different extension: derived, not guessed.
      const sib = await _b2WavSibling(key, downloadHost)
      if (sib) {
        res.setHeader('Content-Type', 'audio/wav')
        res.setHeader('Content-Length', sib.length)
        res.setHeader('Accept-Ranges', 'bytes')
        return res.end(sib)
      }
      const bodyStr = buf.toString('utf8').trim()
      if (bodyStr.startsWith('/')) {
        console.log(`[b2/stream] stub detected — serving local file: ${bodyStr}`)
        let localPath = bodyStr

        // If exact file doesn't exist, search for alternatives (FULL > ALT > STING > BUMPER)
        if (!fs.existsSync(localPath)) {
          const dir = path.dirname(localPath)
          const fileName = path.basename(localPath)
          const baseName = fileName.replace(/_(FULL|ALT|STING|BUMPER)\./i, '_')

          console.log(`[b2/stream] exact path not found: ${localPath}`)
          console.log(`[b2/stream] searching folder: ${dir} for alternatives to ${baseName}`)

          let foundFile = null
          try {
            const files = fs.readdirSync(dir)
            const audioFiles = files.filter(f => /\.(wav|mp3|aif|aiff)$/i.test(f))

            // Try to find FULL, ALT, STING, BUMPER versions in order
            for (const variant of ['_FULL', '_ALT', '_STING', '_BUMPER']) {
              const match = audioFiles.find(f => f.includes(variant))
              if (match) {
                foundFile = path.join(dir, match)
                console.log(`[b2/stream] found alternative: ${foundFile}`)
                break
              }
            }

            // Fall back to any audio file
            if (!foundFile && audioFiles.length) {
              foundFile = path.join(dir, audioFiles[0])
              console.log(`[b2/stream] using first audio file: ${foundFile}`)
            }
          } catch (e) {
            console.error(`[b2/stream] error searching folder: ${e.message}`)
          }

          if (!foundFile) {
            return res.status(404).json({ error: 'Local file and alternatives not found', path: localPath, folder: dir })
          }

          localPath = foundFile
        }
        const stat = fs.statSync(localPath)
        const localMime = path.extname(localPath).toLowerCase() === '.mp3' ? 'audio/mpeg'
          : path.extname(localPath).toLowerCase() === '.aiff' || path.extname(localPath).toLowerCase() === '.aif' ? 'audio/aiff'
          : 'audio/wav'
        const rangeHeader = req.headers.range
        if (rangeHeader) {
          const m = rangeHeader.match(/bytes=(\d*)-(\d*)/)
          const start = m && m[1] ? parseInt(m[1]) : 0
          const end   = m && m[2] ? Math.min(parseInt(m[2]), stat.size - 1) : stat.size - 1
          const chunkSize = end - start + 1
          res.writeHead(206, {
            'Content-Type':   localMime,
            'Content-Range':  `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges':  'bytes',
            'Content-Length': chunkSize,
            'Cache-Control':  'no-cache'
          })
          fs.createReadStream(localPath, { start, end }).pipe(res)
        } else {
          res.writeHead(200, {
            'Content-Type':   localMime,
            'Accept-Ranges':  'bytes',
            'Content-Length': stat.size,
            'Cache-Control':  'no-cache'
          })
          fs.createReadStream(localPath).pipe(res)
        }
        return
      }
    }

    if (clientRange) {
      // `buf` is what B2 returned for the player's own Range header, so it is
      // already the right slice -- no local slicing, and no full object fetched.
      // Reuse B2's Content-Range verbatim where it gave us one; it is authoritative.
      const contentRange = first.headers['content-range'] ||
        `bytes 0-${Math.max(buf.length - 1, 0)}/${total}`
      res.writeHead(206, {
        'Content-Type':   mime,
        'Content-Range':  contentRange,
        'Accept-Ranges':  'bytes',
        'Content-Length': buf.length,
        'Cache-Control':  'private, max-age=3600'
      })
      res.end(buf)
    } else {
      res.writeHead(200, {
        'Content-Type':   mime,
        'Accept-Ranges':  'bytes',
        'Content-Length': total,
        'Cache-Control':  'private, max-age=3600'
      })
      res.end(buf)
    }
  } catch (e) {
    // The mp3 may be ABSENT rather than stubbed -- B2 returns 404 and we reject
    // before ever reaching the stub branch, so the wav fallback never fired and the
    // song 404'd in the player. Same fallback, applied to the missing case too.
    if (!res.headersSent) {
      try {
        const sib = await _b2WavSibling(key, downloadHost)
        if (sib) {
          res.setHeader('Content-Type', 'audio/wav')
          res.setHeader('Content-Length', sib.length)
          res.setHeader('Accept-Ranges', 'bytes')
          return res.end(sib)
        }
      } catch (e2) { console.log('[b2/stream] fallback after error failed:', e2.message) }
    }
    console.error('[b2/stream] error:', e.message, e.detail || '')
    if (!res.headersSent) res.status(e.status || 502).json({ error: e.message, detail: e.detail })
  }
})

// ─── Backblaze B2 routes ───────────────────────────────────────────────────
app.post('/api/b2/authorize', async (req, res) => {
  const { keyId, appKey } = req.body
  try {
    const creds = Buffer.from(`${keyId}:${appKey}`).toString('base64')
    const result = await _b2Request({
      method: 'GET', hostname: 'api.backblazeb2.com',
      urlPath: '/b2api/v3/b2_authorize_account',
      headers: { 'Authorization': `Basic ${creds}` }
    })
    if (result.status === 200) {
      const b = result.body
      b2Auth = {
        accountId:           b.accountId,
        authorizationToken:  b.authorizationToken,
        apiUrl:              b.apiInfo?.storageApi?.apiUrl      || b.apiUrl,
        downloadUrl:         b.apiInfo?.storageApi?.downloadUrl || b.downloadUrl
      }
      return res.json({ ok: true, downloadUrl: b2Auth.downloadUrl })
    }
    res.json({ ok: false, error: result.body?.message || `HTTP ${result.status}` })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.get('/api/b2/status', (req, res) => {
  res.json({ connected: !!b2Auth, lastAuthorizedAt: _b2LastAuthorizedAt, lastError: _b2LastError })
})

// Diagnostic added 2026-09-17 while investigating upload-lot dry-run hangs on
// INTAKE LOT_251202_SNAPPED 48. Reads pool counters directly (no query), so
// it still answers even when the pool itself is fully checked out -- that's
// the whole point: confirm or rule out pool exhaustion at the moment of a
// hang, on demand, instead of only every 60s from the log line above.
app.get('/api/debug/pool-stats', (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  res.json({ ok: true, total: pgPool.totalCount, idle: pgPool.idleCount, waiting: pgPool.waitingCount })
})

app.post('/api/b2/get-song-lots', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Not connected to database' })
  const { skus } = req.body
  if (!Array.isArray(skus) || skus.length === 0) {
    return res.json({ ok: false, error: 'skus must be a non-empty array' })
  }

  try {
    const client = await pgPool.connect()

    // Escape SKUs for SQL
    const skuList = skus.map(s => `'${s.replace(/'/g, "''")}'`).join(',')

    const result = await client.query(`
      SELECT t.sku_root, l.lot_name
      FROM titles t
      LEFT JOIN lot_titles lt ON lt.sku_root = t.sku_root
      LEFT JOIN lots l ON l.lot_id = lt.lot_id
      WHERE t.sku_root IN (${skuList})
      ORDER BY t.sku_root
    `)

    client.release()

    // Format results as object for easy lookup
    const songLots = {}
    result.rows.forEach(row => {
      songLots[row.sku_root] = row.lot_name || 'No Lot'
    })

    res.json({ ok: true, songLots })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

app.get('/api/b2/list-buckets', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'Not authorized' })
  try {
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '')
    const result  = await _b2Request({
      // b2_list_buckets REQUIRES accountId in v3. Without it B2 returns an error,
      // so this endpoint had never once returned a bucket list.
      method: 'GET', hostname: apiHost,
      urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
      headers: { 'Authorization': b2Auth.authorizationToken }
    })
    if (result.status === 200) return res.json({ ok: true, buckets: result.body.buckets || [] })
    res.json({ ok: false, error: result.body?.message || `HTTP ${result.status}` })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/b2/list-files', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'Not authorized' })
  const { bucketId, prefix, maxCount } = req.body
  try {
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '')
    const params  = new URLSearchParams({ bucketId, maxFileCount: maxCount || 1000 })
    if (prefix) params.set('prefix', prefix)
    const result = await _b2Request({
      method: 'GET', hostname: apiHost,
      urlPath: `/b2api/v3/b2_list_file_names?${params}`,
      headers: { 'Authorization': b2Auth.authorizationToken }
    })
    if (result.status === 200) return res.json({ ok: true, files: result.body.files || [], nextFileName: result.body.nextFileName })
    res.json({ ok: false, error: result.body?.message || `HTTP ${result.status}` })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// FULL AUDIT: List all files from B2 with sizes, match to database metadata
app.get('/api/b2/full-audit', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not connected' })

  try {
    console.log('[b2/full-audit] Starting comprehensive B2 audit...')

    // Step 1: Get metadata map from database (single quick query)
    let metadataMap = {}
    if (pgPool) {
      try {
        const client = await pgPool.connect()
        const result = await client.query(`
          SELECT
            ms.b2_key,
            t.sku_root,
            t.title,
            t.composer_id
          FROM mix_stems ms
          LEFT JOIN titles t ON ms.sku_root = t.sku_root
          WHERE ms.b2_key IS NOT NULL AND ms.b2_key != ''
        `)
        client.release()

        result.rows.forEach(row => {
          metadataMap[row.b2_key] = {
            sku: row.sku_root,
            title: row.title,
            composer: row.composer_id
          }
        })
        console.log(`[b2/full-audit] Loaded metadata for ${Object.keys(metadataMap).length} files`)
      } catch (e) {
        console.warn('[b2/full-audit] Database query failed, continuing without metadata:', e.message)
      }
    }

    // Step 2: Get bucket ID (with timeout)
    console.log('[b2/full-audit] Looking up bucket ID...')
    let bucketId = null

    try {
      const apiHostname = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const bucketsPromise = _b2Request({
        method: 'GET',
        hostname: apiHostname,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken }
      })

      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Bucket lookup timeout')), 10000)
      )

      const bucketsResult = await Promise.race([bucketsPromise, timeoutPromise])

      if (bucketsResult.status !== 200) {
        throw new Error(`B2 returned ${bucketsResult.status}: ${bucketsResult.body?.message}`)
      }

      const hausMusicBucket = (bucketsResult.body.buckets || []).find(b => b.bucketName === 'haus-music')
      if (!hausMusicBucket) {
        throw new Error('Bucket haus-music not found')
      }

      bucketId = hausMusicBucket.bucketId
      console.log(`[b2/full-audit] Found bucketId: ${bucketId}`)
    } catch (e) {
      console.warn(`[b2/full-audit] Bucket lookup failed: ${e.message}, using fallback...`)
      // If bucket lookup fails, we'll try list_file_names without specifying bucket
      // and parse the path prefix instead
    }

    if (!bucketId) {
      return res.json({ ok: false, error: 'Could not determine bucket ID. B2 API may be slow - try again in a moment.' })
    }

    // Step 3: List all files from B2
    console.log('[b2/full-audit] Fetching file listing from B2...')
    const stubs = []
    const realAudio = []
    let allB2Files = []
    let nextFileName = null
    let pageNum = 0

    while (true) {
      pageNum++
      const params = new URLSearchParams({
        bucketId: bucketId,
        maxFileCount: '10000'
      })
      if (nextFileName) params.append('startFileName', nextFileName)

      const apiHostname = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const listResult = await _b2Request({
        method: 'GET',
        hostname: apiHostname,
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken }
      })

      if (listResult.status !== 200) {
        console.error(`[b2/full-audit] B2 list failed: ${listResult.status}`, listResult.body)
        return res.json({ ok: false, error: `B2 list failed: ${listResult.body?.message || listResult.status}` })
      }

      const files = listResult.body.files || []
      console.log(`[b2/full-audit] Page ${pageNum}: Got ${files.length} files`)
      allB2Files = allB2Files.concat(files)

      nextFileName = listResult.body.nextFileName
      if (!nextFileName) break

      // Delay between pages
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    console.log(`[b2/full-audit] Total B2 files: ${allB2Files.length}`)

    // Step 4: Classify files
    allB2Files.forEach(file => {
      const size = file.contentLength || 0
      const b2Key = file.fileName
      const meta = metadataMap[b2Key] || {}
      const collection = b2Key.includes('/') ? b2Key.split('/')[0].toUpperCase() : 'OTHER'

      if (size < 1048576 && size > 0) { // < 1MB
        stubs.push({
          b2_key: b2Key,
          sku: meta.sku || '',
          title: meta.title || '',
          composer: meta.composer || '',
          collection: collection,
          size: size
        })
      } else if (size >= 1048576) {
        realAudio.push({
          b2_key: b2Key,
          size: size
        })
      }
    })

    console.log(`[b2/full-audit] Complete: Real: ${realAudio.length}, Stubs: ${stubs.length}`)

    // Step 5: Save CSV
    const csvPath = path.join(os.homedir(), 'Desktop', 'B2_FULL_STUB_AUDIT.csv')
    const csvHeader = 'Composer ID,Song Title,SKU,Collection,File Size (bytes),B2 Path\n'
    const csvRows = stubs.map(s =>
      `"${s.composer || ''}","${s.title || ''}","${s.sku || ''}","${s.collection}",${s.size},"${s.b2_key}"`
    ).join('\n')
    fs.writeFileSync(csvPath, csvHeader + csvRows)
    console.log(`[b2/full-audit] CSV saved to ${csvPath}`)

    res.json({
      ok: true,
      audit: {
        totalB2Files: allB2Files.length,
        realAudio: realAudio.length,
        stubs: stubs.length,
        stubDetails: stubs.slice(0, 100),
        csvPath: csvPath,
        summary: {
          byCollection: Object.fromEntries(
            Object.entries(stubs.reduce((acc, s) => {
              acc[s.collection] = (acc[s.collection] || 0) + 1
              return acc
            }, {}))
          ),
          topComposers: Object.entries(
            stubs.reduce((acc, s) => {
              acc[s.composer] = (acc[s.composer] || 0) + 1
              return acc
            }, {})
          ).sort((a, b) => b[1] - a[1]).slice(0, 15)
        }
      }
    })
  } catch (e) {
    console.error('[b2/full-audit] Error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// BATCH UPLOAD: Upload 800 fixable stubs from SHIPPING to B2
app.get('/api/b2/batch-upload-shipping', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not connected' })

  console.log('[b2/batch-upload-shipping] Starting batch upload...')

  try {
    const csvPath = path.join(os.homedir(), 'Documents/Claude/Projects/ATMOSPHERE/B2_FIXABLE_FROM_SHIPPING.csv')
    const shippingRoot = path.join(os.homedir(), 'Library/CloudStorage/Dropbox/2. COLLECTION UPLOADER/2. ATMOS_Shipping')

    if (!fs.existsSync(csvPath)) {
      return res.json({ ok: false, error: 'CSV not found' })
    }

    // Get bucket ID
    console.log('[b2/batch-upload-shipping] Looking up bucket ID...')
    const apiHostname = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const bucketsResult = await _b2Request({
      method: 'GET',
      hostname: apiHostname,
      urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
      headers: { 'Authorization': b2Auth.authorizationToken }
    })

    if (bucketsResult.status !== 200) {
      return res.json({ ok: false, error: `Failed to list buckets: ${bucketsResult.body?.message}` })
    }

    const hausMusicBucket = (bucketsResult.body.buckets || []).find(b => b.bucketName === 'haus-music')
    if (!hausMusicBucket) {
      return res.json({ ok: false, error: 'Bucket haus-music not found' })
    }

    const bucketId = hausMusicBucket.bucketId
    console.log(`[b2/batch-upload-shipping] Found bucketId: ${bucketId}`)

    const csvContent = fs.readFileSync(csvPath, 'utf8')
    const lines = csvContent.split('\n').filter(l => l.trim())

    const uploadQueue = []
    const skuVersionSeen = new Set()
    let uploadCount = 0
    let errorCount = 0

    // Parse CSV and build upload queue
    for (const line of lines) {
      // Extract fields between quotes: "field1","field2",...
      const fields = []
      let inQuote = false
      let currentField = ''
      for (let i = 0; i < line.length; i++) {
        const char = line[i]
        if (char === '"') {
          inQuote = !inQuote
        } else if (char === ',' && !inQuote) {
          fields.push(currentField)
          currentField = ''
        } else {
          currentField += char
        }
      }
      fields.push(currentField)

      if (fields.length < 6) continue

      const sku = fields[2].trim()
      const b2Path = fields[5].trim()

      if (!sku || !b2Path) continue

      // Extract version from b2_key: HAUS_..._VERSION.ext
      const versionMatch = b2Path.match(/_([A-Z][A-Za-z0-9]*)\.(?:wav|mp3|aiff)$/i)
      const version = versionMatch ? versionMatch[1] : null
      if (!version) continue

      const key = `${sku}_${version}`
      if (skuVersionSeen.has(key)) continue
      skuVersionSeen.add(key)

      // Find source file in SHIPPING
      const shippingFolders = ['260708_TEXAS WIVES_3', '260729_TEXAS WIVES_6', 'CORRECTIONS', 'MIGRATE']
      let sourceFile = null

      for (const folder of shippingFolders) {
        const folderPath = path.join(shippingRoot, folder)
        if (!fs.existsSync(folderPath)) continue

        const entries = fs.readdirSync(folderPath, { withFileTypes: true })
        for (const entry of entries) {
          if (entry.isDirectory() && entry.name.startsWith(sku)) {
            const skuPath = path.join(folderPath, entry.name)
            const files = fs.readdirSync(skuPath)
            const versionPattern = new RegExp(`_${version}\\.(wav|mp3|aiff)$`, 'i')
            const matchedFile = files.find(f => versionPattern.test(f))

            if (matchedFile) {
              sourceFile = path.join(skuPath, matchedFile)
              break
            }
          }
        }
        if (sourceFile) break
      }

      if (sourceFile) {
        uploadQueue.push({ sku, version, sourceFile, b2Path })
      }
    }

    console.log(`[b2/batch-upload-shipping] Found ${uploadQueue.length} files to upload`)

    // Upload in batches
    const batchSize = 10
    for (let i = 0; i < uploadQueue.length; i += batchSize) {
      const batch = uploadQueue.slice(i, i + batchSize)

      const promises = batch.map(async (item) => {
        try {
          const fileData = fs.readFileSync(item.sourceFile)

          // Use b2_get_upload_url to get the actual upload endpoint
          const urlRes = await _b2Request({
            method: 'POST',
            hostname: apiHostname,
            urlPath: '/b2api/v3/b2_get_upload_url',
            headers: { 'Authorization': b2Auth.authorizationToken },
            body: { bucketId: bucketId }
          })

          if (urlRes.status !== 200) {
            if (errorCount < 3) {
              console.log(`[b2/batch-upload-shipping] Upload URL failed: ${urlRes.status}`, urlRes.body?.message)
            }
            errorCount++
            return
          }

          const uploadUrl = urlRes.body.uploadUrl
          const uploadHostname = uploadUrl.replace(/^https?:\/\//, '').split('/')[0]
          const uploadPath = uploadUrl.replace(/^https?:\/\/[^/]+/, '')

          // Upload to the provided URL
          const uploadRes = await _b2Request({
            method: 'POST',
            hostname: uploadHostname,
            urlPath: uploadPath,
            headers: {
              'Authorization': urlRes.body.authorizationToken,
              'X-Bz-File-Name': item.b2Path,
              'X-Bz-Content-Type': 'application/octet-stream',
              'Content-Length': fileData.length
            },
            body: fileData,
            isBuffer: true
          })

          if (uploadRes.status === 200) {
            uploadCount++
          } else {
            if (errorCount < 3) {
              console.log(`[b2/batch-upload-shipping] Upload failed: ${uploadRes.status}`, uploadRes.body?.message)
            }
            errorCount++
          }
        } catch (e) {
          if (errorCount < 3) {
            console.log(`[b2/batch-upload-shipping] Error: ${e.message}`)
          }
          errorCount++
        }
      })

      await Promise.all(promises)

      console.log(`[b2/batch-upload-shipping] Batch ${Math.floor(i/batchSize)+1}: ${uploadCount} uploaded, ${errorCount} errors`)

      if (i + batchSize < uploadQueue.length) {
        await new Promise(resolve => setTimeout(resolve, 500))
      }
    }

    console.log(`[b2/batch-upload-shipping] Complete: ${uploadCount} uploaded, ${errorCount} errors`)
    res.json({
      ok: true,
      uploaded: uploadCount,
      errors: errorCount,
      total: uploadQueue.length
    })

  } catch (e) {
    console.error('[b2/batch-upload-shipping] Error:', e.message)
    res.write(`{"error":"${e.message}"}\n`)
    res.write(']}\n')
    res.end()
  }
})

// RECOVERY: Download real WAV files from old Dropbox, upload to B2 to fix stubs
// Processes composer-by-composer for manageable batches
app.get('/api/b2/recovery-from-dropbox', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not connected' })

  let dropboxToken
  try { dropboxToken = await _dropboxToken() }
  catch (e) { return res.json({ ok: false, error: e.message }) }

  console.log('[b2/recovery] Starting WAV file recovery from old Dropbox (composer-by-composer)...')

  try {
    const csvPath = path.join(os.homedir(), 'Documents/Claude/Projects/ATMOSPHERE/B2_FULL_STUB_AUDIT.csv')
    if (!fs.existsSync(csvPath)) {
      return res.json({ ok: false, error: 'Stub CSV not found' })
    }

    // Parse stubs to get unique composers and their SKUs
    const stubContent = fs.readFileSync(csvPath, 'utf8')
    const composerSkus = {} // { 'R13': [SKUs], 'R46': [SKUs], ... }

    for (const line of stubContent.split('\n')) {
      if (!line.trim()) continue
      const fields = []
      let inQuote = false, current = ''
      for (let i = 0; i < line.length; i++) {
        const char = line[i]
        if (char === '"') inQuote = !inQuote
        else if (char === ',' && !inQuote) { fields.push(current); current = '' }
        else current += char
      }
      fields.push(current)

      if (fields.length >= 3) {
        const sku = fields[2].trim()
        if (sku && sku.length >= 3) {
          const composerId = sku.substring(0, 3) // R13, R46, S33, etc.
          if (!composerSkus[composerId]) composerSkus[composerId] = new Set()
          composerSkus[composerId].add(sku)
        }
      }
    }

    const composers = Object.keys(composerSkus).sort()
    console.log(`[b2/recovery] Found ${composers.length} composers with stubs to recover`)
    console.log(`[b2/recovery] Sample composers: ${composers.slice(0, 10).join(', ')}`)

    // List composer folders in old Dropbox
    console.log('[b2/recovery] Scanning old Dropbox ARCHIVE folders by composer...')

    let foundCount = 0
    let checkedComposers = 0
    let allFolders = []

    // Check each ARCHIVE collection (with number prefixes)
    const archiveCollections = ['1. ARCHIVE_Stratus', '2. ARCHIVE_Cumulus', '3. ARCHIVE_Cirrus', '4. ARCHIVE_Nimbus']

    for (const collection of archiveCollections) {
      try {
        const listRes = await _b2Request({
          method: 'POST',
          hostname: 'api.dropboxapi.com',
          urlPath: '/2/files/list_folder',
          headers: {
            'Authorization': `Bearer ${dropboxToken}`,
            'Content-Type': 'application/json'
          },
          body: { path: `/${collection}` }
        })

        if (listRes.status === 200 && listRes.body.entries) {
          console.log(`[b2/recovery]   ${collection}: ${listRes.body.entries.length} entries`)
          for (const entry of listRes.body.entries) {
            allFolders.push(`${entry.name} (${entry['.tag']})`)
            if (entry['.tag'] === 'folder' && entry.name) {
              // Extract composer ID from folder name (e.g., "R13_Christos Andreou_STRATUS" -> "R13")
              const match = entry.name.match(/^([A-Z]\d+)/)
              if (match) {
                const composerId = match[1]
                if (composerSkus[composerId]) {
                  foundCount++
                  checkedComposers++
                  if (checkedComposers <= 10) {
                    console.log(`[b2/recovery]     ✓ ${entry.name}`)
                  }
                }
              }
            }
          }
        } else {
          console.log(`[b2/recovery]   ${collection}: list returned ${listRes.status}`)
          console.log(`[b2/recovery]     Error: ${JSON.stringify(listRes.body)}`)
        }
      } catch (e) {
        console.log(`[b2/recovery] List error in ${collection}: ${e.message}`)
      }

      await new Promise(resolve => setTimeout(resolve, 200))
    }

    console.log(`[b2/recovery] Sample folders found: ${allFolders.slice(0, 5).join(', ')}`)

    console.log(`[b2/recovery] Found ${foundCount} composer folders in old Dropbox`)

    res.json({
      ok: true,
      status: 'recovery_ready',
      totalComposers: composers.length,
      foundInDropbox: foundCount,
      skusToRecover: Object.values(composerSkus).reduce((sum, set) => sum + set.size, 0),
      message: `Ready to recover ${Object.values(composerSkus).reduce((sum, set) => sum + set.size, 0)} WAV files from ${foundCount} composer folders`,
      nextStep: 'Work list only. Use /api/b2/recover-broken (dry run by default) to move audio.'
    })

  } catch (e) {
    console.error('[b2/recovery] Error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// START RECOVERY: Download from old Dropbox, upload to B2 (runs in background)
// /api/b2/start-recovery was REMOVED 2026-09-04. It uploaded to
//   `${collection}/${composer}/${filename}` -- missing the SKU/title folder --
// never updated mix_stems, sent no X-Bz-Content-Sha1, passed the key raw in
// X-Bz-File-Name (breaks on spaces/apostrophes), and took its work list from a
// CSV frozen 2026-08-10. Use /api/b2/recover-broken. Git history has the old code.

// ─── B2 Missing Files Checker API ──────────────────────────────────────────
app.get('/api/b2/inventory', (req, res) => {
  try {
    const fs = require('fs')
    const path = require('path')

    // Try multiple possible locations for the inventory file
    const possiblePaths = [
      path.join(__dirname, 'b2-all-collections-inventory-2026-08-25T08-27-53.json'),
      path.join(__dirname, 'b2-all-collections-inventory-2026-08-25T08-27-53.json'),
      // Fallback to any b2-all-collections-inventory file
      ...(() => {
        try {
          const files = fs.readdirSync(__dirname)
            .filter(f => f.startsWith('b2-all-collections-inventory') && f.endsWith('.json'))
            .sort()
            .reverse()
            .map(f => path.join(__dirname, f))
          return files
        } catch { return [] }
      })()
    ]

    let inventoryFile = null
    for (const filePath of possiblePaths) {
      try {
        if (fs.existsSync(filePath)) {
          inventoryFile = filePath
          break
        }
      } catch { }
    }

    if (!inventoryFile) {
      throw new Error(`No inventory file found. Checked: ${possiblePaths.join(', ')}`)
    }

    console.log(`[B2Inventory] Loading from ${inventoryFile}`)
    const fileContent = fs.readFileSync(inventoryFile, 'utf8')
    const data = JSON.parse(fileContent)

    // Validate structure
    if (!data.collections || !Array.isArray(data.collections)) {
      throw new Error(`Invalid JSON structure: collections is not an array`)
    }

    // Extract just the filenames for matching
    const filenames = []
    for (const collection of data.collections || []) {
      for (const folder of collection.folders || []) {
        // Add audio files
        for (const audio of folder.audioFiles || []) {
          filenames.push(audio.name)
        }

        // Add stub files too (for completeness)
        for (const stub of folder.stubFiles || []) {
          filenames.push(stub.name)
        }
      }
    }

    console.log(`[B2Inventory] Serving ${filenames.length} files from ${path.basename(inventoryFile)}`)

    // Double-check response format before sending
    if (!Array.isArray(filenames)) {
      throw new Error(`Invalid filenames array construction`)
    }

    res.json({ filenames })
  } catch (error) {
    console.error('[B2Inventory] Error:', error.message)
    res.status(500).json({ error: error.message })
  }
})

// DATABASE AUDIT: Query mix_stems for all b2_keys and check file sizes in B2
app.get('/api/b2/db-audit', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not connected' })

  try {
    const client = await pgPool.connect()
    // Get ALL b2_keys to get total count
    const countResult = await client.query(`SELECT COUNT(*) as cnt FROM mix_stems WHERE b2_key IS NOT NULL AND b2_key != ''`)
    const totalCount = parseInt(countResult.rows[0].cnt)

    // Sample strategy: first 1000 + random sample of remaining
    const sampleSize = Math.min(2000, totalCount)
    const result = await client.query(`
      SELECT b2_key FROM mix_stems
      WHERE b2_key IS NOT NULL AND b2_key != ''
      ORDER BY RANDOM()
      LIMIT $1
    `, [sampleSize])
    client.release()

    const files = result.rows
    console.log(`[b2/db-audit] Found ${files.length} files in mix_stems table`)

    const realAudio = []
    const stubs = []
    const errors = []

    // Check each file's size in B2 using HEAD request
    let checked = 0
    for (const file of files) {
      try {
        // URL-encode the path
        const encodedPath = `/file/haus-music/${file.b2_key.split('/').map(p => encodeURIComponent(p)).join('/')}`
        const headResult = await _b2Request({
          method: 'HEAD', hostname: b2Auth.downloadUrl.replace(/^https?:\/\//, ''),
          urlPath: encodedPath,
          headers: { 'Authorization': b2Auth.authorizationToken }
        })

        // Get size from response headers
        const size = headResult.headers?.['content-length']
          ? parseInt(headResult.headers['content-length'])
          : (headResult.body?.['content-length'] ? parseInt(headResult.body['content-length']) : 0)

        if (checked < 5) {
          console.log(`[b2/db-audit] File ${checked}: ${file.b2_key.substring(0, 50)}... status=${headResult.status} size=${size}`)
        }
        checked++

        if (size < 1000 && size > 0) {
          stubs.push({ name: file.b2_key, size })
        } else if (size >= 1000000) {
          realAudio.push({ name: file.b2_key, size })
        }
      } catch (e) {
        if (errors.length < 10) {
          console.log(`[b2/db-audit] Error checking ${file.b2_key}: ${e.message}`)
          errors.push({ b2_key: file.b2_key, error: e.message })
        }
      }
    }
    console.log(`[b2/db-audit] Checked ${checked} files. Real: ${realAudio.length}, Stubs: ${stubs.length}, Errors: ${errors.length}`)

    // Extrapolate results from sample to total
    const avgRealAudioPercent = files.length > 0 ? (realAudio.length / files.length) : 0
    const avgStubPercent = files.length > 0 ? (stubs.length / files.length) : 0
    const estimatedRealAudio = Math.round(totalCount * avgRealAudioPercent)
    const estimatedStubs = Math.round(totalCount * avgStubPercent)

    res.json({
      ok: true,
      audit: {
        totalTracked: totalCount,
        sampledFiles: files.length,
        realAudio: {
          count: realAudio.length,
          estimatedCount: estimatedRealAudio,
          totalSize: realAudio.reduce((s, f) => s + f.size, 0),
          avgSize: realAudio.length > 0 ? Math.round(realAudio.reduce((s, f) => s + f.size, 0) / realAudio.length) : 0,
          examples: realAudio.slice(0, 5)
        },
        stubs: {
          count: stubs.length,
          estimatedCount: estimatedStubs,
          totalSize: stubs.reduce((s, f) => s + f.size, 0),
          details: stubs.slice(0, 50)
        },
        errors: errors.slice(0, 20)
      }
    })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// QUICK AUDIT: Check if B2 is authorized, then audit if it is
app.get('/api/b2/quick-audit', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not connected. Click "Connect B2" in the app first.' })

  try {
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '')
    console.log('[b2/quick-audit] apiUrl:', b2Auth.apiUrl)
    console.log('[b2/quick-audit] apiHost:', apiHost)

    // Get buckets to find haus-music
    const bucketsParams = new URLSearchParams({ accountId: b2Auth.accountId })
    const bucketsResult = await _b2Request({
      method: 'GET', hostname: apiHost, urlPath: `/b2api/v3/b2_list_buckets?${bucketsParams}`,
      headers: { 'Authorization': b2Auth.authorizationToken }
    })

    console.log('[b2/quick-audit] bucketsResult status:', bucketsResult.status)
    console.log('[b2/quick-audit] bucketsResult body:', JSON.stringify(bucketsResult.body))

    if (bucketsResult.status !== 200) {
      return res.json({ ok: false, error: bucketsResult.body?.message || `HTTP ${bucketsResult.status}: ${JSON.stringify(bucketsResult.body)}` })
    }

    const hausBucket = bucketsResult.body.buckets.find(b => b.bucketName === 'haus-music')
    if (!hausBucket) {
      return res.json({ ok: false, error: 'haus-music bucket not found' })
    }

    // Now fetch from the audit endpoint internally
    const bucketId = hausBucket.bucketId
    const allFiles = []
    let startFileName = null
    let startFileId = null

    // Paginate through all file versions
    while (true) {
      const params = new URLSearchParams({ bucketId, maxFileCount: 10000 })
      if (startFileName) params.set('startFileName', startFileName)
      if (startFileId) params.set('startFileId', startFileId)

      const result = await _b2Request({
        method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_versions?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken }
      })

      if (result.status !== 200) {
        return res.json({ ok: false, error: result.body?.message || `HTTP ${result.status}` })
      }

      // Only count latest version (hide=false or action=upload)
      const latestFiles = (result.body.files || []).filter(f => !f.action || f.action === 'upload')
      allFiles.push(...latestFiles)

      if (!result.body.nextFileName) break
      startFileName = result.body.nextFileName
      startFileId = result.body.nextFileId || null
    }

    // Categorize by size
    const stubs = allFiles.filter(f => f.size < 1000)
    const realAudio = allFiles.filter(f => f.size >= 1000000)
    const other = allFiles.filter(f => f.size >= 1000 && f.size < 1000000)

    // List stub files for inspection
    const stubDetails = stubs.map(f => ({
      name: f.fileName,
      size: f.size,
      uploadTime: f.uploadTimestamp
    }))

    res.json({
      ok: true,
      audit: {
        totalFiles: allFiles.length,
        realAudio: {
          count: realAudio.length,
          totalSize: realAudio.reduce((s, f) => s + f.size, 0),
          avgSize: realAudio.length > 0 ? Math.round(realAudio.reduce((s, f) => s + f.size, 0) / realAudio.length) : 0
        },
        stubs: {
          count: stubs.length,
          totalSize: stubs.reduce((s, f) => s + f.size, 0),
          details: stubDetails.slice(0, 100) // First 100 stubs for inspection
        },
        other: {
          count: other.length,
          totalSize: other.reduce((s, f) => s + f.size, 0)
        }
      }
    })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// AUDIT: List all files with sizes to detect stubs vs real audio
app.get('/api/b2/audit', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'Not authorized' })
  const { bucketId } = req.query
  if (!bucketId) return res.json({ ok: false, error: 'bucketId required' })

  try {
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '')
    const allFiles = []
    let startFileName = null
    let startFileId = null

    // Paginate through all file versions
    while (true) {
      const params = new URLSearchParams({ bucketId, maxFileCount: 10000 })
      if (startFileName) params.set('startFileName', startFileName)
      if (startFileId) params.set('startFileId', startFileId)

      const result = await _b2Request({
        method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_versions?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken }
      })

      if (result.status !== 200) {
        return res.json({ ok: false, error: result.body?.message || `HTTP ${result.status}` })
      }

      // Only count latest version (hide=false)
      const latestFiles = (result.body.files || []).filter(f => !f.action || f.action === 'upload')
      allFiles.push(...latestFiles)

      if (!result.body.nextFileName) break
      startFileName = result.body.nextFileName
      startFileId = result.body.nextFileId || null
    }

    // Categorize by size
    const stubs = allFiles.filter(f => f.size < 1000)
    const realAudio = allFiles.filter(f => f.size >= 1000000)
    const other = allFiles.filter(f => f.size >= 1000 && f.size < 1000000)

    // List stub files for inspection
    const stubDetails = stubs.map(f => ({
      name: f.fileName,
      size: f.size,
      uploadTime: f.uploadTimestamp
    }))

    res.json({
      ok: true,
      audit: {
        totalFiles: allFiles.length,
        realAudio: {
          count: realAudio.length,
          totalSize: realAudio.reduce((s, f) => s + f.size, 0),
          avgSize: realAudio.length > 0 ? Math.round(realAudio.reduce((s, f) => s + f.size, 0) / realAudio.length) : 0
        },
        stubs: {
          count: stubs.length,
          totalSize: stubs.reduce((s, f) => s + f.size, 0),
          details: stubDetails.slice(0, 100) // First 100 stubs for inspection
        },
        other: {
          count: other.length,
          totalSize: other.reduce((s, f) => s + f.size, 0)
        }
      }
    })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

app.get('/api/b2/download-token', (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'Not authorized' })
  res.json({ ok: true, token: b2Auth.authorizationToken })
})

app.post('/api/b2/get-upload-url', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'Not authorized' })
  const { bucketId } = req.body
  try {
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '')
    const result  = await _b2Request({
      method: 'POST', hostname: apiHost, urlPath: '/b2api/v3/b2_get_upload_url',
      headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
      body: { bucketId }
    })
    if (result.status === 200) return res.json({ ok: true, uploadUrl: result.body.uploadUrl, uploadAuthToken: result.body.authorizationToken })
    res.json({ ok: false, error: result.body?.message || `HTTP ${result.status}` })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Upload: browser sends file to server, server pushes to B2
app.post('/api/b2/upload-file', upload.single('file'), async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'Not authorized' })
  const { uploadUrl, uploadAuthToken, b2FileName, mimeType, filePath } = req.body
  const tempPath = req.file?.path
  // Two shapes: a multipart upload (browser drag-and-drop) leaves a temp file,
  // or an absolute path (intake) which we read in place -- the audio is already
  // on this machine, so there is no reason to push it through the browser.
  let sourcePath = tempPath
  if (!sourcePath && filePath) {
    if (!path.isAbsolute(filePath)) return res.json({ ok: false, error: 'filePath must be absolute' })
    if (!fs.existsSync(filePath))   return res.json({ ok: false, error: `file not found: ${filePath}` })
    sourcePath = filePath
  }
  if (!sourcePath) return res.json({ ok: false, error: 'No file received' })
  try {
    const fileBuffer = fs.readFileSync(sourcePath)
    // Refuse implausibly small audio. This is the check that would have caught
    // the path-as-payload bug on the first upload instead of after the fact.
    if (/\.(wav|mp3|aif|aiff)$/i.test(b2FileName || '') && fileBuffer.length < 1024) {
      if (tempPath) { try { fs.unlinkSync(tempPath) } catch {} }
      return res.json({ ok: false, error: `refusing to upload ${fileBuffer.length}-byte audio file (${b2FileName}) — source looks empty or is a placeholder` })
    }
    const sha1       = crypto.createHash('sha1').update(fileBuffer).digest('hex')
    const uploadHost = uploadUrl.replace(/^https?:\/\/([^/]+).*/, '$1')
    const uploadPath = uploadUrl.replace(/^https?:\/\/[^/]+/, '')
    const result     = await _b2Request({
      method: 'POST', hostname: uploadHost, urlPath: uploadPath, isBuffer: true,
      body: fileBuffer,
      headers: {
        'Authorization':    uploadAuthToken,
        'X-Bz-File-Name':   encodeURIComponent(b2FileName).replace(/%2F/g, '/'),
        'Content-Type':     mimeType || 'application/octet-stream',
        'X-Bz-Content-Sha1': sha1
      }
    })
    if (tempPath) { try { fs.unlinkSync(tempPath) } catch {} }
    const parsed = JSON.parse(result.body.toString())
    if (result.status === 200) {
      const downloadUrl = `${b2Auth.downloadUrl}/file/${parsed.bucketName}/${parsed.fileName}`
      return res.json({ ok: true, fileId: parsed.fileId, fileName: parsed.fileName, downloadUrl })
    }
    res.json({ ok: false, error: parsed?.message || `HTTP ${result.status}` })
  } catch (e) {
    if (tempPath) { try { fs.unlinkSync(tempPath) } catch {} }
    res.json({ ok: false, error: e.message })
  }
})

// --- B2 verification -------------------------------------------------------
// Nothing here has ever checked that what mix_stems claims is in B2 actually is.
// That is how intake could store ~130 bytes of file path instead of audio for
// weeks unnoticed: the player streams from the LOCAL disk (audioUrl ->
// /api/audio/stream), never from B2.
//   ok / stub (present but <1KB) / missing (row has a key, bucket has nothing)
app.get('/api/b2/verify', async (req, res) => {
  if (!b2Auth)  return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  let bucketId = req.query.bucketId
  if (!bucketId) {
    // Resolve haus-music by name, same as the other B2 routes do, so callers
    // do not have to go hunting for an id.
    try {
      const apiH = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const br = await _b2Request({
        method: 'GET', hostname: apiH,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken }
      })
      // _b2Request already JSON-parses non-buffer responses; body is an object.
      const bb = br.body
      bucketId = (bb.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    } catch (e) { return res.json({ ok: false, error: `could not resolve bucket: ${e.message}` }) }
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })
  }
  const since  = req.query.since  || null
  const prefix = req.query.prefix || ''
  const STUB_LIMIT = 1024
  try {
    // Query Postgres FIRST. Listing 250k+ B2 objects takes minutes, and running
    // it before the query left the pg connection idle long enough to die with
    // "Connection terminated unexpectedly" on the full-catalogue sweep.
    const q = since
      ? `SELECT m.sku_root, m.filename, m.b2_key, t.title
           FROM mix_stems m JOIN titles t ON t.sku_root = m.sku_root
          WHERE m.b2_key IS NOT NULL AND t.created_at >= $1`
      : `SELECT m.sku_root, m.filename, m.b2_key, t.title
           FROM mix_stems m JOIN titles t ON t.sku_root = m.sku_root
          WHERE m.b2_key IS NOT NULL`
    const rows = (await _pgRetry(q, since ? [since] : [])).rows
    // Only remember sizes for keys we actually care about -- no point holding
    // 250k entries when we are asking about a fraction of them.
    const wanted = new Set(rows.map(r => r.b2_key))
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const sizes = new Map()
    let startFileName = null, pages = 0, listed = 0
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (prefix)        params.set('prefix', prefix)
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Request({
        method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken }
      })
      const body = r.body   // already parsed
      if (r.status !== 200) return res.json({ ok: false, error: body?.message || `list failed HTTP ${r.status}` })
      for (const f of body.files || []) if (wanted.has(f.fileName)) sizes.set(f.fileName, f.contentLength)
      listed += (body.files || []).length
      startFileName = body.nextFileName
      pages++
    } while (startFileName && pages < 100)

    const bad = []
    let ok = 0, stub = 0, missing = 0
    for (const row of rows) {
      const size = sizes.get(row.b2_key)
      if (size === undefined)     { missing++; bad.push({ ...row, problem: 'missing', b2_size: null }) }
      else if (size < STUB_LIMIT) { stub++;    bad.push({ ...row, problem: 'stub',    b2_size: size }) }
      else ok++
    }

    const report = { generated: new Date().toISOString(), bucketId, prefix, since,
                     b2_objects_listed: listed, rows_checked: rows.length, ok, stub, missing, bad }
    let reportPath = null
    try {
      reportPath = path.join(__dirname, `b2-verify-${Date.now()}.json`)
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2))
    } catch (e) { console.warn('[b2-verify] could not write report:', e.message) }

    console.log(`[b2-verify] ${ok} ok, ${stub} stub, ${missing} missing (of ${rows.length} rows, ${listed} objects)`)
    res.json({ ok: true, b2_objects_listed: listed, rows_checked: rows.length,
               counts: { ok, stub, missing }, reportPath, sample: bad.slice(0, 200) })
  } catch (e) {
    console.error('[b2-verify] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// --- B2 repair ---------------------------------------------------------------
// Re-uploads stems that are stubs or missing in B2, taking the bytes from the
// local shipping copy (which is correct and correctly named). Defaults to a dry
// run so you can see coverage before anything is written.
//   GET /api/b2/repair?dryRun=1            what could be fixed, and what cannot
//   GET /api/b2/repair?dryRun=0&limit=100  actually re-upload, capped
// B2 over a long run drops connections. A single ECONNRESET during the 26-page
// bucket listing used to abort the whole repair, discarding the work done so far.
async function _b2Retry(opts, label = 'b2', tries = 4) {
  let lastErr
  for (let i = 1; i <= tries; i++) {
    try { return await _b2Request(opts) }
    catch (e) {
      lastErr = e
      console.warn(`[b2-retry] ${label} attempt ${i}/${tries} failed: ${e.message}`)
      if (i < tries) await new Promise(r => setTimeout(r, 1000 * i))
    }
  }
  throw lastErr
}

async function _b2GetUploadUrl(bucketId) {
  const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
  const r = await _b2Retry({
    method: 'POST', hostname: apiHost, urlPath: '/b2api/v3/b2_get_upload_url',
    headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
    body: { bucketId }
  })
  if (r.status !== 200) throw new Error(r.body?.message || `get_upload_url HTTP ${r.status}`)
  return r.body
}

// The archive Dropbox mirrors the B2 bucket exactly, one level down: the bucket's
// top-level album folder maps to a numbered ARCHIVE_ folder and everything below
// is identical. So an archive path can be DERIVED from the b2_key rather than
// guessed by filename -- one exact candidate per row, no ambiguity.
// '5. DNU' is deliberately absent: Do Not Use.
const ARCHIVE_ALBUM_DIRS = {
  stratus: '1. ARCHIVE_Stratus',
  cumulus: '2. ARCHIVE_Cumulus',
  cirrus:  '3. ARCHIVE_Cirrus',
  nimbus:  '4. ARCHIVE_Nimbus',
}
function _archivePathForKey(archiveRoot, b2Key) {
  if (!archiveRoot || !b2Key) return null
  const parts = String(b2Key).split('/')
  if (parts.length < 2) return null
  const dir = ARCHIVE_ALBUM_DIRS[parts[0].toLowerCase()]
  if (!dir) return null
  return path.join(archiveRoot, dir, ...parts.slice(1))
}

function _indexShipping(root) {
  // filename -> [absolute paths]. Duplicates are kept so we can refuse to guess.
  const idx = new Map()
  const walk = dir => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (/\.(wav|mp3|aif|aiff)$/i.test(e.name)) {
        if (!idx.has(e.name)) idx.set(e.name, [])
        idx.get(e.name).push(full)
      }
    }
  }
  walk(root)
  return idx
}

app.get('/api/b2/repair', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.query.dryRun !== '0'
  const limit  = parseInt(req.query.limit || '0') || 0
  const STUB_LIMIT = 1024
  try {
    // There is more than one shipping location: the live one (Downloads, chosen
    // to avoid cloud-storage stubs) and the legacy Dropbox one still holding
    // July's deliverables. Indexing only cfg.hausjup reported files as "no local
    // copy" when they were sitting in the other. Index every root that exists.
    const roots = []
    try {
      const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.haus-workspace-cfg.json'), 'utf8'))
      if (c.hausjup) roots.push(c.hausjup)
    } catch {}
    roots.push(path.join(os.homedir(), 'Downloads', '1. ATMOS_SHIPPING'))
    roots.push(path.join(os.homedir(), 'Library/CloudStorage/Dropbox/2. COLLECTION UPLOADER/2. ATMOS_Shipping'))
    for (const extra of String(req.query.extraRoots || '').split(',').map(x => x.trim()).filter(Boolean)) roots.push(extra)
    const shippingRoots = [...new Set(roots)].filter(r => { try { return fs.existsSync(r) } catch { return false } })
    if (!shippingRoots.length) {
      return res.json({ ok: false, error: `no shipping folder found. Tried: ${roots.join(' | ')}` })
    }

    let bucketId = req.query.bucketId
    if (!bucketId) {
      const apiH = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const br = await _b2Request({ method: 'GET', hostname: apiH,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken } })
      bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    }
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    const rows = (await _pgRetry(
      `SELECT m.mix_stem_id, m.sku_root, m.filename, m.b2_key
         FROM mix_stems m WHERE m.b2_key IS NOT NULL`)).rows
    const wanted = new Set(rows.map(r => r.b2_key))

    const sizes = new Map()
    let startFileName = null, pages = 0
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET',
        hostname: b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, ''),
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `list page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) if (wanted.has(f.fileName)) sizes.set(f.fileName, f.contentLength)
      startFileName = r.body.nextFileName
      pages++
    } while (startFileName && pages < 100)

    const broken = rows.filter(r => {
      const s = sizes.get(r.b2_key)
      return s === undefined || s < STUB_LIMIT
    })

    const idx = new Map()
    for (const root of shippingRoots) {
      for (const [name, paths] of _indexShipping(root)) {
        if (!idx.has(name)) idx.set(name, [])
        idx.get(name).push(...paths)
      }
    }
    const archiveRoot = req.query.archiveRoot || null
    const repairable = [], noLocal = [], ambiguous = []
    let fromShipping = 0, fromArchive = 0
    for (const r of broken) {
      const hits = idx.get(r.filename) || []
      if (hits.length === 1) { repairable.push({ ...r, localPath: hits[0], source: 'shipping' }); fromShipping++; continue }
      // Shipping could not place it. Try the archive, whose path is derivable.
      const archived = _archivePathForKey(archiveRoot, r.b2_key)
      if (archived) {
        let exists = false
        try { exists = fs.existsSync(archived) } catch {}
        if (exists) { repairable.push({ ...r, localPath: archived, source: 'archive' }); fromArchive++; continue }
      }
      if (hits.length === 0) noLocal.push(r)
      else                   ambiguous.push({ ...r, candidates: hits })
    }

    if (dryRun) {
      console.log(`[b2-repair] DRY RUN — ${broken.length} broken, ${repairable.length} repairable, ${noLocal.length} no local copy, ${ambiguous.length} ambiguous`)
      return res.json({ ok: true, dryRun: true, shippingRoots,
        archiveRoot: archiveRoot || '(not supplied)',
        counts: { broken: broken.length, repairable: repairable.length,
                  fromShipping, fromArchive,
                  noLocal: noLocal.length, ambiguous: ambiguous.length },
        noLocalSample: noLocal.slice(0, 50), ambiguousSample: ambiguous.slice(0, 20) })
    }

    const todo = limit ? repairable.slice(0, limit) : repairable
    let fixed = 0
    const failures = []
    for (const r of todo) {
      try {
        const buf = fs.readFileSync(r.localPath)
        if (buf.length < STUB_LIMIT) { failures.push({ ...r, error: `local file is only ${buf.length} bytes` }); continue }
        const up = await _b2GetUploadUrl(bucketId)
        const sha1 = crypto.createHash('sha1').update(buf).digest('hex')
        const mime = r.filename.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav'
        const result = await _b2Retry({
          method: 'POST',
          hostname: up.uploadUrl.replace(/^https?:\/\/([^/]+).*/, '$1'),
          urlPath: up.uploadUrl.replace(/^https?:\/\/[^/]+/, ''),
          isBuffer: true, body: buf,
          headers: { 'Authorization': up.authorizationToken,
                     'X-Bz-File-Name': encodeURIComponent(r.b2_key).replace(/%2F/g, '/'),
                     'Content-Type': mime, 'X-Bz-Content-Sha1': sha1 }
        }, r.filename)
        const parsed = JSON.parse(result.body.toString())
        if (result.status !== 200) { failures.push({ ...r, error: parsed?.message || `HTTP ${result.status}` }); continue }
        if (parsed.contentLength !== buf.length) {
          failures.push({ ...r, error: `B2 stored ${parsed.contentLength}, expected ${buf.length}` }); continue
        }
        fixed++
        if (fixed % 25 === 0) console.log(`[b2-repair] ${fixed}/${todo.length}`)
      } catch (e) { failures.push({ ...r, error: e.message }) }
    }
    console.log(`[b2-repair] done — ${fixed} re-uploaded, ${failures.length} failed`)
    res.json({ ok: true, dryRun: false, attempted: todo.length, fixed,
               failed: failures.length, remaining: repairable.length - todo.length,
               noLocal: noLocal.length, failures: failures.slice(0, 50) })
  } catch (e) {
    console.error('[b2-repair] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// --- B2 bucket scan ----------------------------------------------------------
// /api/b2/verify is DATABASE-driven: it walks mix_stems rows that carry a
// b2_key and asks whether the object is good. A stub sitting in B2 that NO row
// points at is invisible to it. The 2026-08-12 audit counted 30,703 stubs
// across four collections while the DB-driven sweep found 2,016 -- that gap is
// the blind spot, not good news.
//
// This scans the BUCKET itself: every object, sized, grouped by collection,
// then cross-referenced against mix_stems to separate "known to the catalogue"
// from orphans.
//   GET /api/b2/scan
app.get('/api/b2/scan', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  const STUB_LIMIT = parseInt(req.query.stubLimit || '1024')
  try {
    let bucketId = req.query.bucketId
    if (!bucketId) {
      const apiH = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const br = await _b2Retry({ method: 'GET', hostname: apiH,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
      bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    }
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    const byCollection = new Map()   // collection -> { total, stub, bytes }
    const stubKeys = []
    let total = 0, stubs = 0, pages = 0, startFileName = null
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET',
        hostname: b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, ''),
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `scan page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) {
        const coll = (f.fileName.split('/')[0] || '(root)').toLowerCase()
        if (!byCollection.has(coll)) byCollection.set(coll, { total: 0, stub: 0, bytes: 0 })
        const c = byCollection.get(coll)
        c.total++; c.bytes += f.contentLength; total++
        if (f.contentLength < STUB_LIMIT) { c.stub++; stubs++; stubKeys.push(f.fileName) }
      }
      startFileName = r.body.nextFileName
      pages++
      if (pages % 5 === 0) console.log(`[b2-scan] ${total} objects, ${stubs} stubs so far…`)
    } while (startFileName && pages < 200)

    // Which stubs does the catalogue actually know about?
    let known = 0, orphan = 0
    if (pgPool && stubKeys.length) {
      try {
        const rows = (await _pgRetry(
          `SELECT b2_key FROM mix_stems WHERE b2_key = ANY($1::text[])`, [stubKeys])).rows
        known = rows.length
        orphan = stubKeys.length - known
      } catch (e) { console.warn('[b2-scan] cross-reference failed:', e.message) }
    }

    const collections = [...byCollection.entries()]
      .map(([name, c]) => ({ collection: name, objects: c.total, stubs: c.stub,
                             gb: +(c.bytes / 1e9).toFixed(1) }))
      .sort((a, b) => b.stubs - a.stubs)

    const report = { generated: new Date().toISOString(), stubLimit: STUB_LIMIT,
                     totalObjects: total, totalStubs: stubs,
                     stubsKnownToCatalogue: known, stubsOrphaned: orphan,
                     collections, stubKeys }
    let reportPath = null
    try {
      reportPath = path.join(__dirname, `b2-scan-${Date.now()}.json`)
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2))
    } catch (e) { console.warn('[b2-scan] could not write report:', e.message) }

    console.log(`[b2-scan] ${total} objects, ${stubs} stubs (${known} in catalogue, ${orphan} orphaned)`)
    res.json({ ok: true, totalObjects: total, totalStubs: stubs,
               stubsKnownToCatalogue: known, stubsOrphaned: orphan,
               collections, reportPath, stubSample: stubKeys.slice(0, 30) })
  } catch (e) {
    console.error('[b2-scan] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// --- B2 relinking ------------------------------------------------------------
// 41,543 stems carry no b2_key, and the assumption has been that their audio
// must be re-uploaded from the old Dropbox. But the bucket holds ~255,000
// objects while mix_stems references only ~164,500 keys -- roughly 90,000
// objects nothing points at. If the Stratus/Cumulus/Cirrus audio was uploaded
// during the original migration and simply never linked back, this is a
// matching problem, not a bandwidth problem.
//
// Matches an unlinked stem to an existing object ONLY when all three hold:
//   - exactly one object in the bucket has that filename
//   - its path contains the stem's sku_root (so same-named files across SKUs
//     cannot cross-link)
//   - it is >= 1KB (never link a stub)
// Anything less certain is reported, not guessed.
//   GET /api/b2/link?dryRun=1        coverage report, writes nothing
//   GET /api/b2/link?dryRun=0        sets b2_key on confident matches
app.get('/api/b2/link', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.query.dryRun !== '0'
  const limit  = parseInt(req.query.limit || '0') || 0
  const STUB_LIMIT = 1024
  try {
    const rows = (await _pgRetry(
      `SELECT m.mix_stem_id, m.sku_root, m.filename
         FROM mix_stems m WHERE m.b2_key IS NULL`)).rows
    if (!rows.length) return res.json({ ok: true, message: 'no unlinked stems' })

    let bucketId = req.query.bucketId
    if (!bucketId) {
      const apiH = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const br = await _b2Retry({ method: 'GET', hostname: apiH,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
      bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    }
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    const wantedNames = new Set(rows.map(r => r.filename))
    const byName = new Map()   // filename -> [{key, size}]
    let pages = 0, startFileName = null, scanned = 0
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET',
        hostname: b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, ''),
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `link page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) {
        scanned++
        const base = f.fileName.split('/').pop()
        if (!wantedNames.has(base)) continue
        if (!byName.has(base)) byName.set(base, [])
        byName.get(base).push({ key: f.fileName, size: f.contentLength })
      }
      startFileName = r.body.nextFileName
      pages++
    } while (startFileName && pages < 200)

    const linkable = [], notFound = [], ambiguous = [], stubOnly = []
    let tieBroken = 0
    for (const r of rows) {
      const cands = byName.get(r.filename) || []
      if (!cands.length) { notFound.push(r); continue }
      // the object's path must name this SKU, or it belongs to a different track
      const sameSku = cands.filter(c => c.key.includes('/' + r.sku_root))
      if (!sameSku.length)    { notFound.push(r); continue }
      const real = sameSku.filter(c => c.size >= STUB_LIMIT)
      if (!real.length)       { stubOnly.push({ ...r, candidates: sameSku }); continue }
      if (real.length > 1) {
        // Duplicates in the bucket, from two upload passes under slightly
        // different folder spellings -- a composer typo ("Ethan Meixsell" vs
        // "Ethan Miexsell"), a longer form of a name, or a "_Snapped" suffix.
        // When every candidate is the SAME BYTE SIZE they are the same audio and
        // the choice is arbitrary: take the shortest key, then lexicographically,
        // so the result is deterministic and re-runnable. Candidates that differ
        // in size might be different takes -- never guess at those.
        const sizes = new Set(real.map(c => c.size))
        if (sizes.size === 1) {
          const pick = real.slice().sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key))[0]
          linkable.push({ ...r, b2_key: pick.key, size: pick.size, tieBreak: true })
          tieBroken++
          continue
        }
        ambiguous.push({ ...r, candidates: real }); continue
      }
      linkable.push({ ...r, b2_key: real[0].key, size: real[0].size })
    }

    const counts = { unlinked: rows.length, linkable: linkable.length,
                     ofWhichTieBroken: tieBroken,
                     notFound: notFound.length, ambiguous: ambiguous.length,
                     stubOnly: stubOnly.length }
    let reportPath = null
    try {
      reportPath = path.join(__dirname, `b2-link-${Date.now()}.json`)
      fs.writeFileSync(reportPath, JSON.stringify({ generated: new Date().toISOString(),
        objectsScanned: scanned, counts, linkable, notFound, ambiguous, stubOnly }, null, 2))
    } catch (e) { console.warn('[b2-link] could not write report:', e.message) }

    if (dryRun) {
      console.log(`[b2-link] DRY RUN — ${counts.linkable}/${counts.unlinked} linkable, ${counts.notFound} not in bucket, ${counts.ambiguous} ambiguous, ${counts.stubOnly} stub-only`)
      return res.json({ ok: true, dryRun: true, objectsScanned: scanned, counts, reportPath,
                        linkableSample: linkable.slice(0, 20), notFoundSample: notFound.slice(0, 20) })
    }

    const todo = limit ? linkable.slice(0, limit) : linkable
    // One UPDATE per row meant 41,000 round trips, and Neon dropped the
    // connection repeatedly under that load. Batched, it is ~83 statements.
    // Rows in a failed batch keep b2_key NULL, so re-running picks them up --
    // the guard makes this safely repeatable.
    const CHUNK = 500
    let updated = 0, batchFailures = 0
    for (let i = 0; i < todo.length; i += CHUNK) {
      const slice = todo.slice(i, i + CHUNK)
      const ids   = slice.map(l => l.mix_stem_id)
      const keys  = slice.map(l => l.b2_key)
      let done = false
      for (let attempt = 1; attempt <= 3 && !done; attempt++) {
        try {
          const r = await _pgRetry(
            `UPDATE mix_stems m SET b2_key = v.key
               FROM (SELECT unnest($1::int[]) AS id, unnest($2::text[]) AS key) v
              WHERE m.mix_stem_id = v.id AND m.b2_key IS NULL`, [ids, keys])
          updated += r.rowCount
          done = true
        } catch (e) {
          console.warn(`[b2-link] batch ${i / CHUNK + 1} attempt ${attempt}/3 failed: ${e.message}`)
          if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt))
        }
      }
      if (!done) batchFailures += slice.length
      if ((i / CHUNK) % 10 === 0) console.log(`[b2-link] ${updated}/${todo.length}`)
    }
    if (batchFailures) console.warn(`[b2-link] ${batchFailures} row(s) skipped after retries — re-run to pick them up`)
    console.log(`[b2-link] done — ${updated} linked, ${linkable.length - todo.length} remaining`)
    res.json({ ok: true, dryRun: false, counts, updated, skipped: batchFailures,
               remaining: linkable.length - todo.length, reportPath })
  } catch (e) {
    console.error('[b2-link] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})


// ─── Missing stem rows: create, don't just update ────────────────────────────
// /api/b2/rebuild-stem-keys and /api/b2/link can only UPDATE a row that already
// exists. 3,261 titles have NO mix_stems rows at all, so neither can ever help
// them -- that is why they stayed invisible to every audit (all of which start
// WHERE b2_key IS NOT NULL). This creates the missing rows from what is actually
// in the bucket.
//
// _detectStemName is PORTED VERBATIM from index.html. If you change one, change
// both -- a divergence here silently mislabels stems.
function _detectStemName(filename) {
  // Returns the stem role, or the raw token when it is not recognised -- NEVER
  // 'FULL'. The old version returned 'FULL' for anything it did not know, so a
  // `..._LongSting.wav` or `..._30.wav` was recorded as the full mix. That matters:
  // several queries pick a song's full mix with upper(stem_name)='FULL', so a
  // mislabelled bumper can be served AS the full track. Measured damage across the
  // catalogue's life: ~275 rows (2026-09-08).
  //
  // Three changes from the original:
  //  1. Scan EVERY underscore segment, not only the last. Composers put the role in
  //     the middle: HAUS_S86b_Everything's Bigger In Texas_A_ALT_TEX HEARTLAND.wav
  //  2. PRESERVE the variant letter. ALTa/ALTb and BUMPERa are distinct stems; the
  //     old /^ALT/ collapsed them all to ALT and lost the distinction.
  //  3. Unknown -> return the token as written. Recording what was actually there
  //     lets a human see it; inventing 'FULL' hides it.
  // Segments must match a role EXACTLY, which keeps the earlier fix that stopped
  // "StingRay" being read as STING.
  const ROLES = [
    ['NODNB', 'NoDNB'], ['DNB', 'DNB'], ['NODRUMS', 'NoDrums'], ['DRUMS', 'DRUMS'],
    ['NOVOX', 'NoVox'], ['NOLEAD', 'NoLead'], ['NOLEADS', 'NoLead'],
    ['NOSYNTHS', 'NoSynths'], ['NOSTRINGS', 'NoStrings'], ['NOPIANO', 'NoPiano'],
    ['NOBASS', 'NoBass'], ['PIANO', 'PIANO'], ['GUITARS', 'GUITARS'],
    ['LOWGTR', 'LowGtr'], ['PERC', 'PERC'], ['SIB', 'SIB'], ['30', '30'],
  ]
  const VARIANT = [['STING', 'STING'], ['BUMPER', 'BUMPER'], ['ALT', 'ALT'], ['FULL', 'FULL']]
  const base = String(filename).replace(/\.[^.]+$/, '')
  const segs = base.split('_').map(x => x.trim()).filter(Boolean)
  let unknownTail = null
  for (let i = segs.length - 1; i >= 0; i--) {
    const v = segs[i].toUpperCase()
    const flat = ROLES.find(r => r[0] === v)
    if (flat) return flat[1]
    // FULL / STING / BUMPER / ALT may carry a trailing variant letter: STINGa, ALTb
    for (const [key, canon] of VARIANT) {
      if (v === key) return canon
      if (v.startsWith(key) && /^[A-Z]$/.test(v.slice(key.length))) return canon + v.slice(key.length).toLowerCase()
    }
    if (unknownTail === null && i === segs.length - 1) unknownTail = segs[i]
  }
  return unknownTail || 'FULL'
}

// Pull the sku_root out of a B2 key. The SKU appears either as the song folder
// (nimbus/R48_Name_NIMBUS/R48a0014_Title/HAUS_....wav) or, for the older
// specialty families, as the first token of the filename
// (cumulus/C27_.../1.SINGLE INSTRUMENT BUMPERS/C27a0152_SIB_CoalTrain_E_FULL.wav).
// Take the LAST match: it is the most specific. Measured 2026-09-09: this yields
// a sku_root for 87.3% of the bucket's 255,532 objects (30,406 distinct SKUs).
const _SKU_IN_PATH = /(?:^|\/)([A-Z][0-9]{2}[a-z][0-9A-Za-z]{3,5})(?=[_ ]|\/|$)/g
function _skuFromKey (key) {
  let last = null, m
  _SKU_IN_PATH.lastIndex = 0
  while ((m = _SKU_IN_PATH.exec(key)) !== null) last = m[1]
  return last
}


// GET /api/b2/create-stems
//   ?dryRun=1        (DEFAULT) report only, writes nothing
//   ?dryRun=0        insert the rows
//   ?cohort=NAME     restrict to one work_queue cohort
//   ?limit=N         cap the number of TITLES processed
//
// Same guards as /api/b2/link, plus two the inventory of 2026-09-09 earned:
//   - never trust the `music/` tree. 62% of it (19,357 objects) is one
//     1,233-byte HTML error page, and the rest is duplicates with junk
//     appended past the WAV header. Nothing there is unique but `test.wav`.
//   - never link an object under 1KB (a stub is a path written as text).
// If a title yields two files that map to the SAME stem_name, that is
// ambiguous: it is REPORTED, never guessed at.
app.get('/api/b2/create-stems', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.query.dryRun !== '0'
  const cohort = req.query.cohort || null
  const lotParam = req.query.lot || null
  const limit  = parseInt(req.query.limit || '0') || 0
  const STUB_LIMIT = 1024
  const AUDIO = /\.(wav|mp3|aif|aiff)$/i

  try {
    // DEFAULT: titles that have NO stem rows at all.
    //
    // ?lot=<lot folder name>: every SKU in that lot folder, INCLUDING titles
    // that already have some stem rows. THE ZERO-ROWS-ONLY RULE SILENTLY LOSES
    // FILES -- a song folder holding 7 files whose title already had a single
    // row from an earlier run was skipped entirely, and the other 6 uploads
    // were recorded nowhere. They sat in B2, invisible to the app, with no
    // error anywhere. Found 2026-09-11 while hardening the migration.
    const params = []
    let sql
    if (lotParam) {
      const lotDirCS = path.join(req.query.base || LOT_BASE_DEFAULT, lotParam)
      if (!fs.existsSync(lotDirCS)) return res.json({ ok: false, error: `lot folder not found: ${lotDirCS}` })
      const lotSkus = [...new Set(_lotScan(lotDirCS).songs.map(x => x.skuRoot))]
      if (!lotSkus.length) return res.json({ ok: false, error: 'no audio found in that lot' })
      params.push(lotSkus)
      sql = `SELECT t.sku_root, t.title FROM titles t WHERE t.sku_root = ANY($1::text[])`
    } else {
      sql = `SELECT t.sku_root, t.title
               FROM titles t
              WHERE NOT EXISTS (SELECT 1 FROM mix_stems m WHERE m.sku_root = t.sku_root)`
      if (cohort) {
        params.push(cohort)
        sql += ` AND EXISTS (SELECT 1 FROM work_queue w
                              WHERE w.sku_root = t.sku_root
                                AND w.cohort = $${params.length}
                                AND w.resolved_at IS NULL)`
      }
    }
    sql += ' ORDER BY t.sku_root'
    if (limit) sql += ` LIMIT ${limit}`
    // _pgRetry, not pgPool.query: Neon drops idle clients, and this endpoint then
    // spends minutes paging the bucket. Grabbing a dead client here killed the run
    // on 2026-09-10 ("[pool] client removed" then "Connection terminated
    // unexpectedly"). Same trap as hide-strays. One retry gets a fresh connection.
    const titles = (await _pgRetry(sql, params, 'create-stems titles')).rows
    if (!titles.length) return res.json({ ok: true, message: 'no titles without stem rows', cohort })
    const wanted = new Map(titles.map(t => [t.sku_root, t.title]))

    let bucketId = req.query.bucketId
    const apiH = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    if (!bucketId) {
      const br = await _b2Retry({ method: 'GET', hostname: apiH,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
      bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    }
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    // Index the bucket by sku_root, keeping only files that could be a stem.
    const bySku = new Map()
    let pages = 0, startFileName = null, scanned = 0, skippedMusic = 0, skippedStub = 0
    do {
      const p = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) p.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET', hostname: apiH,
        urlPath: `/b2api/v3/b2_list_file_names?${p}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `create-stems page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) {
        scanned++
        if (f.fileName.startsWith('music/')) { skippedMusic++; continue }
        if (!AUDIO.test(f.fileName)) continue
        if (f.contentLength < STUB_LIMIT) { skippedStub++; continue }
        const sku = _skuFromKey(f.fileName)
        if (!sku || !wanted.has(sku)) continue
        if (!bySku.has(sku)) bySku.set(sku, [])
        // contentSha1 is "none" for large multipart uploads; store null then.
        const sh = /^[0-9a-f]{40}$/i.test(f.contentSha1 || '') ? f.contentSha1 : null
        bySku.get(sku).push({ key: f.fileName, size: f.contentLength, sha1: sh })
      }
      startFileName = r.body.nextFileName
      pages++
    } while (startFileName && pages < 200)

    // Everything already recorded for these SKUs. Needed because ?lot= widens
    // `wanted` to titles that ALREADY have rows -- without this we would insert
    // a second copy of every existing row. There is no unique index on b2_key
    // to save us (29 keys are legitimately duplicated today), so this is the
    // only guard.
    const existing = (await _pgRetry(
      `SELECT sku_root, stem_name, filename, b2_key FROM mix_stems
        WHERE sku_root = ANY($1::text[])`,
      [[...wanted.keys()]], 'create-stems existing')).rows
    const haveKey  = new Set(existing.filter(r => r.b2_key).map(r => r.b2_key))
    const haveStem = new Set(existing.map(r => `${r.sku_root}\u0000${r.stem_name}\u0000${r.filename}`))

    const toInsert = [], ambiguous = [], noAudio = [], alreadyRecorded = []
    for (const [sku, title] of wanted) {
      const files = bySku.get(sku)
      if (!files || !files.length) { noAudio.push({ sku_root: sku, title }); continue }
      // Group by stem_name AND EXTENSION. A song legitimately has both
      // ..._FULL.wav and ..._FULL.mp3 -- mix_stems already stores those as two
      // rows with the same stem_name. Keying on stem_name alone called 37,338
      // of those normal pairs "ambiguous" and would have skipped every one.
      // A genuine ambiguity is two files with the SAME stem AND SAME extension,
      // i.e. the same stem in two different folders (the _Snapped case).
      const byStem = new Map()
      for (const f of files) {
        const base = f.key.split('/').pop()
        const ext  = (base.match(/\.([^.]+)$/) || [,''])[1].toLowerCase()
        const stem = _detectStemName(base)
        const k    = stem + '\u0000' + ext
        if (!byStem.has(k)) byStem.set(k, [])
        byStem.get(k).push({ ...f, stem })
      }
      for (const [, fs] of byStem) {
        const stem = fs[0].stem
        if (fs.length > 1) {
          // Same stem, same extension, different folders. Erik's rule (2026-09-09)
          // is that the EARLIEST lot is the song's home and any later one is a
          // client delivery copy -- but lot dates are not in hand here, so this
          // is reported for a human, never guessed.
          ambiguous.push({ sku_root: sku, title, stem_name: stem,
                           candidates: fs.map(x => ({ key: x.key, size: x.size })) })
          continue
        }
        const fname = fs[0].key.split('/').pop()
        if (haveKey.has(fs[0].key) || haveStem.has(`${sku}\u0000${stem}\u0000${fname}`)) {
          alreadyRecorded.push({ sku_root: sku, b2_key: fs[0].key }); continue
        }
        toInsert.push({ sku_root: sku, stem_name: stem, filename: fname,
                        b2_key: fs[0].key, size: fs[0].size, sha1: fs[0].sha1 })
      }
    }

    let inserted = 0
    if (!dryRun && toInsert.length) {
      for (let i = 0; i < toInsert.length; i += 500) {
        const batch = toInsert.slice(i, i + 500)
        const r = await _pgRetry(
          `INSERT INTO mix_stems (sku_root, stem_name, filename, b2_key, size_bytes, sha1, source_lot)
           SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[],
                                $5::bigint[], $6::text[], $7::text[])
           ON CONFLICT DO NOTHING`,
          [batch.map(x => x.sku_root), batch.map(x => x.stem_name),
           batch.map(x => x.filename), batch.map(x => x.b2_key),
           batch.map(x => x.size), batch.map(x => x.sha1),
           batch.map(() => lotParam)],
          `create-stems insert ${i}`)
        inserted += r.rowCount || 0
      }
    }

    const stamp = Date.now()
    const reportPath = path.join(__dirname, `b2-create-stems-${stamp}.json`)
    fs.writeFileSync(reportPath, JSON.stringify(
      { generated: new Date().toISOString(), dryRun, cohort, objectsScanned: scanned,
        skippedMusicTree: skippedMusic, skippedStubs: skippedStub,
        toInsert, ambiguous, noAudio }, null, 2))

    res.json({ ok: true, dryRun, cohort,
      objectsScanned: scanned, skippedMusicTree: skippedMusic, skippedStubs: skippedStub,
      lot: lotParam,
      counts: { titlesConsidered: wanted.size,
                titlesWithAudio: bySku.size,
                rowsToCreate: toInsert.length,
                inserted,
                alreadyRecorded: alreadyRecorded.length,
                ambiguous: ambiguous.length,
                titlesWithNoAudio: noAudio.length },
      reportPath,
      sample: toInsert.slice(0, 15),
      ambiguousSample: ambiguous.slice(0, 5),
      noAudioSample: noAudio.slice(0, 10) })
  } catch (e) {
    console.error('[create-stems]', e)
    res.json({ ok: false, error: e.message })
  }
})

// --- B2 self-heal ------------------------------------------------------------
// The archive Dropbox is cloud-only, so it cannot be read from disk. But the
// bucket contains duplicates: the same file uploaded twice under slightly
// different folder spellings (a composer typo, a longer form of a name, a
// "_Snapped" suffix). The link dry run found 6,877 such pairs. So where a stub
// has a healthy twin elsewhere in the bucket, B2 can repair itself -- a
// server-side copy, no download, no upload, no bandwidth through the Mac.
//
// Same guards as the linker: the twin must carry the same sku_root in its path,
// be at least 1KB, and be the only candidate. Never guesses.
//   GET /api/b2/heal?dryRun=1   what could be healed from within the bucket
//   GET /api/b2/heal?dryRun=0   perform the server-side copies
app.get('/api/b2/heal', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.query.dryRun !== '0'
  const limit  = parseInt(req.query.limit || '0') || 0
  const STUB_LIMIT = 1024
  try {
    let bucketId = req.query.bucketId
    if (!bucketId) {
      const apiH = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const br = await _b2Retry({ method: 'GET', hostname: apiH,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
      bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    }
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    const rows = (await _pgRetry(
      `SELECT mix_stem_id, sku_root, filename, b2_key
         FROM mix_stems WHERE b2_key IS NOT NULL`)).rows

    const byKey = new Map(), byName = new Map()
    let pages = 0, startFileName = null
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET',
        hostname: b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, ''),
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `heal page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) {
        byKey.set(f.fileName, { size: f.contentLength, id: f.fileId })
        const base = f.fileName.split('/').pop()
        if (!byName.has(base)) byName.set(base, [])
        byName.get(base).push({ key: f.fileName, size: f.contentLength, id: f.fileId })
      }
      startFileName = r.body.nextFileName
      pages++
    } while (startFileName && pages < 200)

    const healable = [], noTwin = []
    for (const r of rows) {
      const cur = byKey.get(r.b2_key)
      if (cur && cur.size >= STUB_LIMIT) continue          // already fine
      const twins = (byName.get(r.filename) || []).filter(c =>
        c.key !== r.b2_key && c.size >= STUB_LIMIT && c.key.includes('/' + r.sku_root))
      if (twins.length === 1) healable.push({ ...r, from: twins[0].key, fromId: twins[0].id, size: twins[0].size })
      else if (twins.length > 1) {
        const sizes = new Set(twins.map(t => t.size))
        if (sizes.size === 1) {
          const pick = twins.slice().sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key))[0]
          healable.push({ ...r, from: pick.key, fromId: pick.id, size: pick.size, tieBreak: true })
        } else noTwin.push({ ...r, problem: 'multiple twins of differing size', candidates: twins })
      }
      else noTwin.push({ ...r, problem: cur ? 'stub, no healthy twin' : 'missing, no twin' })
    }

    let reportPath = null
    try {
      reportPath = path.join(__dirname, `b2-heal-${Date.now()}.json`)
      fs.writeFileSync(reportPath, JSON.stringify({ generated: new Date().toISOString(),
        counts: { broken: healable.length + noTwin.length, healable: healable.length, noTwin: noTwin.length },
        healable, noTwin }, null, 2))
    } catch (e) { console.warn('[b2-heal] could not write report:', e.message) }

    if (dryRun) {
      console.log(`[b2-heal] DRY RUN — ${healable.length} healable from within the bucket, ${noTwin.length} without a twin`)
      return res.json({ ok: true, dryRun: true,
        counts: { broken: healable.length + noTwin.length, healable: healable.length, noTwin: noTwin.length },
        reportPath, healableSample: healable.slice(0, 20), noTwinSample: noTwin.slice(0, 20) })
    }

    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const todo = limit ? healable.slice(0, limit) : healable
    let copied = 0
    const failures = []
    for (const h of todo) {
      try {
        const r = await _b2Retry({ method: 'POST', hostname: apiHost,
          urlPath: '/b2api/v3/b2_copy_file',
          headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
          body: { sourceFileId: h.fromId, fileName: h.b2_key, destinationBucketId: bucketId }
        }, h.filename)
        if (r.status !== 200) { failures.push({ ...h, error: r.body?.message || `HTTP ${r.status}` }); continue }
        if (r.body.contentLength !== h.size) {
          failures.push({ ...h, error: `copy landed ${r.body.contentLength}, expected ${h.size}` }); continue
        }
        copied++
        if (copied % 100 === 0) console.log(`[b2-heal] ${copied}/${todo.length}`)
      } catch (e) { failures.push({ ...h, error: e.message }) }
    }
    console.log(`[b2-heal] done — ${copied} copied within B2, ${failures.length} failed`)
    res.json({ ok: true, dryRun: false, attempted: todo.length, copied, failed: failures.length,
               remaining: healable.length - todo.length, noTwin: noTwin.length,
               reportPath, failures: failures.slice(0, 30) })
  } catch (e) {
    console.error('[b2-heal] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// ─── Relocate stray bucket-root objects ──────────────────────────────────────
// b2BackfillMigrate() (index.html) used the bare 3-char composer prefix as the
// whole folder, so 92 rows written 24-27 Aug landed at the BUCKET ROOT:
//   R48/R48a5744_Caught In Your Spell/HAUS_....wav
// rather than
//   nimbus/R48_Michael Toland_NIMBUS/R48a5744_.../HAUS_....wav
// The source bug is fixed; this moves the objects already written that way.
// Server-side b2_copy_file only -- nothing is downloaded or re-uploaded, and the
// stray originals are LEFT IN PLACE (deleting them is a separate decision).
// Dry run unless ?dryRun=0.
const ALBUM_BY_DIGIT = { '1': 'stratus', '2': 'cumulus', '3': 'cirrus', '4': 'nimbus' }
const COLLECTION_PREFIXES = ['nimbus/', 'stratus/', 'cirrus/', 'cumulus/', 'music/']

app.get('/api/b2/relocate-strays', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.query.dryRun !== '0'
  const limit  = parseInt(req.query.limit || '0') || 0
  const STUB_LIMIT = 1024
  try {
    let bucketId = req.query.bucketId
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    if (!bucketId) {
      const br = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
      bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    }
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    // 1. Rows whose key is not under a known collection prefix. Query FIRST, before
    //    the long bucket listing, so the PG connection is not left idle (that is what
    //    killed the first full sweep).
    const notLike = COLLECTION_PREFIXES.map((_, i) => `b2_key NOT LIKE $${i + 1}`).join(' AND ')
    const strays = (await _pgRetry(
      `SELECT mix_stem_id, sku_root, filename, b2_key
         FROM mix_stems
        WHERE b2_key IS NOT NULL AND ${notLike}
        ORDER BY b2_key`,
      COLLECTION_PREFIXES.map(p => p + '%'))).rows

    if (!strays.length) return res.json({ ok: true, dryRun, counts: { strays: 0 }, note: 'no stray keys found' })

    // 2. Composer names, one query.
    const prefixes = [...new Set(strays.map(r => r.sku_root.slice(0, 3).toUpperCase()))]
    const cRows = (await _pgRetry(
      `SELECT upper(composer_id) AS cid, full_name FROM composers WHERE upper(composer_id) = ANY($1)`,
      [prefixes])).rows
    const nameOf = new Map(cRows.map(r => [r.cid, r.full_name]))

    // 3. Bucket inventory.
    const byKey = new Map()
    let pages = 0, startFileName = null
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `relocate page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) byKey.set(f.fileName, { size: f.contentLength, id: f.fileId })
      startFileName = r.body.nextFileName
      pages++
    } while (startFileName && pages < 200)

    // 4. Plan. Anything unresolvable is refused, never guessed.
    const plan = [], refused = []
    for (const r of strays) {
      const prefix = r.sku_root.slice(0, 3).toUpperCase()
      const digit  = r.sku_root.slice(-1)
      const album  = ALBUM_BY_DIGIT[digit]
      if (!album) { refused.push({ ...r, reason: `unknown album digit '${digit}'` }); continue }
      const fullName = nameOf.get(prefix)
      if (!fullName) { refused.push({ ...r, reason: `no composers row for ${prefix}` }); continue }

      const rest = String(r.b2_key).split('/').slice(1).join('/')
      if (!rest) { refused.push({ ...r, reason: 'key has no path below the root segment' }); continue }
      const newKey = `${album}/${prefix}_${fullName}_${album.toUpperCase()}/${rest}`
      if (newKey === r.b2_key) { refused.push({ ...r, reason: 'already correct' }); continue }

      const src = byKey.get(r.b2_key)
      if (!src) { refused.push({ ...r, reason: 'stray object not present in bucket' }); continue }
      if (src.size < STUB_LIMIT) { refused.push({ ...r, reason: `source is a ${src.size}-byte stub` }); continue }

      const dst = byKey.get(newKey)
      if (dst && dst.size === src.size) { plan.push({ ...r, newKey, size: src.size, action: 'relink' }); continue }
      if (dst && dst.size !== src.size) {
        refused.push({ ...r, newKey, reason: `destination exists at ${dst.size} bytes, source is ${src.size}` }); continue
      }
      plan.push({ ...r, newKey, srcId: src.id, size: src.size, action: 'copy' })
    }

    let reportPath = null
    try {
      reportPath = path.join(__dirname, `b2-relocate-${Date.now()}.json`)
      fs.writeFileSync(reportPath, JSON.stringify({ generated: new Date().toISOString(),
        counts: { strays: strays.length, plan: plan.length, refused: refused.length },
        plan, refused }, null, 2))
    } catch (e) { console.warn('[b2-relocate] could not write report:', e.message) }

    const counts = {
      strays: strays.length,
      copy:   plan.filter(p => p.action === 'copy').length,
      relink: plan.filter(p => p.action === 'relink').length,
      refused: refused.length,
    }
    if (dryRun) {
      console.log(`[b2-relocate] DRY RUN - ${counts.copy} to copy, ${counts.relink} relink-only, ${counts.refused} refused`)
      return res.json({ ok: true, dryRun: true, counts, reportPath,
        planSample: plan.slice(0, 20), refusedSample: refused.slice(0, 20) })
    }

    // 5. Execute. Copy, verify the byte count, only then update the row.
    const todo = limit ? plan.slice(0, limit) : plan
    let copied = 0, relinked = 0
    const failures = []
    // Do every B2 copy FIRST and bank the verified successes. The DB update used to
    // sit inside this loop, which meant the Neon connection idled through the whole
    // bucket listing and then through every copy -- it dropped on the first UPDATE
    // ("Connection terminated unexpectedly") and nothing was recorded. Copies are
    // idempotent (a re-run sees them as 'relink'), so this ordering is safe.
    const done = []
    for (const p of todo) {
      try {
        if (p.action === 'copy') {
          const r = await _b2Retry({ method: 'POST', hostname: apiHost,
            urlPath: '/b2api/v3/b2_copy_file',
            headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
            body: { sourceFileId: p.srcId, fileName: p.newKey, destinationBucketId: bucketId }
          }, p.filename)
          if (r.status !== 200) { failures.push({ ...p, error: r.body?.message || `HTTP ${r.status}` }); continue }
          if (r.body.contentLength !== p.size) {
            failures.push({ ...p, error: `copy landed ${r.body.contentLength}, expected ${p.size}` }); continue
          }
          copied++
        } else relinked++
        done.push(p)
        if (done.length % 25 === 0) console.log(`[b2-relocate] ${done.length}/${todo.length} copied`)
      } catch (e) { failures.push({ ...p, error: e.message }) }
    }

    // Record the verified moves in batches of 200 via unnest(). Retried once, because
    // the pool's connection may well have gone stale during the copies -- the retry
    // gets a fresh one.
    let updated = 0
    for (let i = 0; i < done.length; i += 200) {
      const chunk = done.slice(i, i + 200)
      const ids   = chunk.map(c => c.mix_stem_id)
      const keys  = chunk.map(c => c.newKey)
      const sql   = `UPDATE mix_stems m SET b2_key = u.k
                       FROM (SELECT unnest($1::int[]) AS id, unnest($2::text[]) AS k) u
                      WHERE m.mix_stem_id = u.id`
      let ok = false
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        try { const r = await _pgRetry(sql, [ids, keys]); updated += r.rowCount; ok = true }
        catch (e) {
          if (attempt === 0) { console.warn('[b2-relocate] update chunk failed, retrying:', e.message); await new Promise(r => setTimeout(r, 1000)) }
          else chunk.forEach(c => failures.push({ ...c, error: 'copied to B2 but DB update failed: ' + e.message }))
        }
      }
    }
    if (updated !== done.length) {
      console.warn(`[b2-relocate] WARNING: ${done.length} objects in place but only ${updated} rows updated -- re-run to reconcile`)
    }
    console.log(`[b2-relocate] done - ${copied} copied, ${relinked} relinked, ${updated} rows updated, ${failures.length} failed. Stray originals left in place.`)
    res.json({ ok: true, dryRun: false, attempted: todo.length, copied, relinked,
               updated, failed: failures.length, remaining: plan.length - todo.length,
               refused: refused.length, reportPath, failures: failures.slice(0, 30) })
  } catch (e) {
    console.error('[b2-relocate] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// A pooled connection can go stale while a long B2 listing runs, surfacing as
// "Connection terminated unexpectedly" on the next query. Retry once: the pool
// hands back a fresh client on the second attempt.
// Neon is SERVERLESS: its compute suspends when idle and can take several
// seconds to wake. Two attempts one second apart was not enough — on 2026-09-10
// both attempts landed inside the wake window and upload-lot died with
// "Connection terminated unexpectedly". Back off instead: 1s, 2s, 4s, 8s.
// Only retries connection-level failures; a genuine SQL error throws at once
// rather than being retried four times.
async function _pgRetry(sql, params = [], label = 'query') {
  const ATTEMPTS = 5
  let last
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try { return await pgPool.query(sql, params) }
    catch (e) {
      last = e
      const transient = /terminated|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|Connection|socket|starting up|shutting down|timeout/i.test(e.message || '')
      if (!transient || attempt === ATTEMPTS - 1) throw e
      const wait = 1000 * Math.pow(2, attempt)
      console.warn(`[pg] ${label} failed (${e.message}) — waking/reconnecting, retry ${attempt + 1}/${ATTEMPTS - 1} in ${wait}ms`)
      await new Promise(r => setTimeout(r, wait))
    }
  }
  throw last
}

// A single checked-out client can't resume mid-transaction after a dropped
// connection (the exact "Connection terminated unexpectedly" Neon
// serverless-wake-up failure mode documented elsewhere in this codebase --
// see claude/handoff-2026-10-21-royalty-tracker-title-matching-and-safety-incident.md),
// so this retries the WHOLE attempt -- fresh connection, fresh BEGIN, all of
// `fn`'s writes, COMMIT -- rather than retrying one query at a time the way
// `_pgRetry` does against the shared pool. On any error, ROLLBACK is
// attempted (best-effort; a dead connection may not accept it, which is
// fine -- the server-side transaction is gone with the connection either
// way) and the client is always released. `fn` receives the checked-out
// client and MUST use `client.query(...)`, never `_pgRetry`/`pgPool.query`,
// for every statement that needs to be part of the transaction.
// A non-transient error (anything that isn't this known connection-drop
// class) is NOT retried -- it throws immediately on attempt 1, same
// first-attempt-fails-fast behavior as `_pgRetry`, so callers can rely on
// errors like a thrown "duplicate" marker (see importOneCueSheet) never
// silently retrying 4 times before surfacing.
async function _pgRetryTransaction(fn, label, attempts = 4) {
  let last
  for (let attempt = 0; attempt < attempts; attempt++) {
    const client = await pgPool.connect()
    try {
      await client.query('BEGIN')
      const result = await fn(client)
      await client.query('COMMIT')
      return result
    } catch (e) {
      try { await client.query('ROLLBACK') } catch {}
      last = e
      const transient = /terminated|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|Connection|socket|starting up|shutting down|timeout/i.test(e.message || '')
      if (!transient || attempt === attempts - 1) throw e
      const wait = 1000 * Math.pow(2, attempt)
      console.warn(`[pg] ${label} failed (${e.message}) — retrying whole transaction, attempt ${attempt + 1}/${attempts - 1} in ${wait}ms`)
      await new Promise(r => setTimeout(r, wait))
    } finally {
      client.release()
    }
  }
  throw last
}

// ─── Refresh the stub audit from LIVE state ─────────────────────────────────
// /api/b2/recovery-from-dropbox and /api/b2/start-recovery read their work list
// from B2_FULL_STUB_AUDIT.csv -- a STATIC snapshot taken 2026-08-10, before the
// recovery. It still lists 30,703 stubs / 15,009 SKUs, none of which reflects the
// 41,327 relinked, 486 healed and 573 re-uploaded on 2026-09-03. Running the
// recovery against it would re-fetch thousands of files that are already correct.
//
// This regenerates that CSV from what B2 and Postgres hold right now, in the
// identical 6-column format, so the recovery code needs no changes.
// Broken = the object is ABSENT from the bucket, or under 1KB (a stub).
// The old CSV is renamed aside, never overwritten in place.
app.get('/api/b2/stub-audit-refresh', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const write = req.query.write === '1'
  const STUB_LIMIT = 1024
  try {
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const br = await _b2Retry({ method: 'GET', hostname: apiHost,
      urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
      headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
    const bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    // Bucket first; Postgres afterwards, close to the point of use.
    const sizeOf = new Map()
    let pages = 0, startFileName = null
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `audit page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) sizeOf.set(f.fileName, f.contentLength)
      startFileName = r.body.nextFileName
      pages++
    } while (startFileName && pages < 200)

    const rows = (await _pgRetry(
      `SELECT ms.sku_root, ms.filename, ms.b2_key, t.title
         FROM mix_stems ms
         LEFT JOIN titles t ON t.sku_root = ms.sku_root
        WHERE ms.b2_key IS NOT NULL`, [], 'stub audit rows')).rows

    const broken = []
    let missing = 0, stub = 0
    for (const r of rows) {
      const size = sizeOf.get(r.b2_key)
      if (size === undefined) { broken.push({ ...r, size: 0, why: 'missing' }); missing++ }
      else if (size < STUB_LIMIT) { broken.push({ ...r, size, why: 'stub' }); stub++ }
    }

    const q = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`
    const lines = ['Composer ID,Song Title,SKU,Collection,File Size (bytes),B2 Path']
    for (const b of broken) {
      const composerId = String(b.sku_root || '').match(/^[A-Za-z]\d{2}[a-z]?/i)?.[0] || ''
      const collection = String(b.b2_key).split('/')[0].toUpperCase()
      lines.push([q(composerId), q(b.title), q(b.sku_root), q(collection), b.size, q(b.b2_key)].join(','))
    }
    const csv = lines.join('\n') + '\n'

    const csvPath = path.join(os.homedir(), 'Documents/Claude/Projects/ATMOSPHERE/B2_FULL_STUB_AUDIT.csv')
    const skus = new Set(broken.map(b => b.sku_root))
    const counts = { checked: rows.length, broken: broken.length, missing, stub,
                     distinctSkus: skus.size, csvLines: lines.length - 1 }

    if (!write) {
      return res.json({ ok: true, dryRun: true, counts, csvPath,
        note: 'nothing written - call again with ?write=1 to replace the CSV (old one renamed aside)',
        sample: broken.slice(0, 10).map(b => ({ sku: b.sku_root, why: b.why, key: b.b2_key })) })
    }

    let backup = null
    if (fs.existsSync(csvPath)) {
      backup = csvPath.replace(/\.csv$/, `.stale-${Date.now()}.csv`)
      fs.renameSync(csvPath, backup)
    }
    fs.writeFileSync(csvPath, csv)
    console.log(`[stub-audit] wrote ${broken.length} broken rows (${skus.size} SKUs); old CSV -> ${backup}`)
    res.json({ ok: true, dryRun: false, counts, csvPath, backup })
  } catch (e) {
    console.error('[stub-audit] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})


// ─── LOT MIGRATION: shared helpers + the verification gate ───────────────────
// Added 2026-09-11.
//
// The upload path was well defended against uploading GARBAGE (cloud-only
// guard, sha1, three size checks) and poorly defended against uploading
// correctly and then LOSING TRACK of it. A lot is not finished because a run
// printed ok:true. A lot is finished because /api/b2/verify-lot says PASS.
const LOT_BASE_DEFAULT = path.join(os.homedir(),
  'Library/CloudStorage/Dropbox/2. COLLECTION UPLOADER/4. SKU but not tagged')
const LOT_AUDIO = /\.(wav|mp3|aif|aiff)$/i
const LOT_COLL  = { '1': 'stratus', '2': 'cumulus', '3': 'cirrus', '4': 'nimbus' }

// Letters and digits only, lowercased. Folder names mix spaces, underscores,
// CamelCase, parentheses and apostrophes interchangeably -- compare
// "THE ACTION IS GO(Includes Vcls)_A_SoHoEDM" against "The Action Is Go" with
// anything less aggressive and you get false mismatches.
function _lotNorm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '') }

// Does this folder name actually contain the catalogue title for its SKU?
// A folder whose SKU has a typo that happens to land on a DIFFERENT real title
// uploads that audio under the wrong song, and every other check we have
// passes -- sizes match, sha1 matches, the row inserts cleanly. SIX such
// mis-attachments were already sitting in mix_stems when this was written
// (S60a12253 in C32b3173's folder, T31a0013 in T31a0063's, S33a2461 in
// S33a2541's). This is the only check that catches them.
// Smallest edit distance between `needle` and ANY substring of `hay`
// (Sellers' variant). Row 0 is all zeros so a match may begin anywhere, and
// the answer is the minimum of the final row so it may end anywhere. That
// tolerance is the point: a folder name carries a SKU prefix and trailing key
// and tag tokens that the catalogue title does not.
// Returns 1 = the title appears verbatim, 0 = nothing in common.
function _lotFuzzyContains(hay, needle) {
  if (!needle || !hay) return 0
  const n = needle.length, m = hay.length
  let prev = new Array(m + 1).fill(0), cur = new Array(m + 1).fill(0)
  for (let i = 1; i <= n; i++) {
    cur[0] = i
    for (let j = 1; j <= m; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1,
                        prev[j - 1] + (needle[i - 1] === hay[j - 1] ? 0 : 1))
    }
    const t = prev; prev = cur; cur = t
  }
  return 1 - (Math.min(...prev) / n)
}

// THE TITLE CROSS-CHECK.
// upload-lot takes each song's SKU from the FIRST TOKEN of its folder name, so
// a mistyped digit that lands on a different real title uploads that audio
// under the wrong song and every other check still passes -- sizes match, sha1
// matches, the row inserts cleanly. Six such mis-attachments were already in
// mix_stems on 2026-09-11 (S60a12253 sitting in C32b3173's folder, T31a0013 in
// T31a0063's, S33a2461 in S33a2541's). Comparing the folder's TITLE TEXT to
// the catalogue title is the only independent signal we have.
//
// THRESHOLD 0.55, CHOSEN FROM THE DATA, NOT FROM TASTE. Measured over the
// 30,063 catalogue songs that have a per-song folder:
//   - Demanding a literal substring rejected 4.6% of the real catalogue.
//   - Folders legitimately drop a leading word ("AC America The Beautiful"
//     filed as AMERICA THE BEAUTIFUL, "Just Looking For Trouble" as
//     "Looking For Trouble") or carry typos ("Suprise", "Agressive",
//     "On Your Gaurd", "Fundemental"). Every one of the 14 closest calls in
//     the catalogue was the SAME SONG.
//   - Worst benign case measured: "RIMSKY KORSAKOV The Flight Of The
//     Bumblebee" vs a folder without the composer prefix, ~0.63.
//   - Genuine mis-attachments score 0.17 - 0.27.
// Nothing lands between 0.28 and 0.62, so 0.55 has margin on both sides.
//
// RESIDUAL RISK, ACCEPTED DELIBERATELY: two distinct works whose titles differ
// by a letter or two ("Shade" / "Shades") would pass. No automated check
// catches that -- only someone listening.
function _lotTitleMatches(folderName, title) {
  const t = _lotNorm(title)
  if (!t) return false
  const f = _lotNorm(folderName)
  if (f.includes(t)) return true
  return _lotFuzzyContains(f, t) >= 0.55
}

// Walk one lot folder. blocks === 0 means Dropbox has NOT materialised the
// bytes; st.size is still accurate, so VERIFYING an online-only lot is fine.
// Only UPLOADING needs the bytes present.
function _lotScan(lotDir) {
  const songs = []
  let cloudOnly = 0, onDisk = 0, cloudBytes = 0
  for (const entry of fs.readdirSync(lotDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const files = []
    const walk = d => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, f.name)
        if (f.isDirectory()) { walk(full); continue }
        if (!LOT_AUDIO.test(f.name)) continue
        const st = fs.statSync(full)
        if (st.blocks === 0) { cloudOnly++; cloudBytes += st.size } else onDisk++
        files.push({ path: full, name: f.name, size: st.size, blocks: st.blocks })
      }
    }
    walk(path.join(lotDir, entry.name))
    if (!files.length) continue
    songs.push({ folder: entry.name, skuRoot: entry.name.split('_')[0], files })
  }
  return { songs, cloudOnly, onDisk, cloudBytes }
}

// The composer folder the catalogue ACTUALLY USES MOST for each SKU's
// composer+collection. Derived, never constructed -- constructing it is what
// produced the 92 stray root keys. Majority wins because B2 contains strays
// (nimbus/C32_Hugo McLaughlin_NIMBUS has 19 objects, C32b_... has 5).
async function _lotResolveSkus(skus) {
  return (await _pgRetry(
    `WITH folder_use AS (
       SELECT left(m.sku_root,3) AS cid,
              split_part(m.b2_key,'/',1) AS coll,
              split_part(m.b2_key,'/',1) || '/' || split_part(m.b2_key,'/',2) AS folder,
              count(*) AS n
         FROM mix_stems m
        WHERE m.b2_key IS NOT NULL AND m.b2_key LIKE '%/%/%'
        GROUP BY 1,2,3
     )
     SELECT t.sku_root, t.title, f.folder AS sibling_key, f.n AS folder_objects
       FROM titles t
       LEFT JOIN LATERAL (
         SELECT folder, n FROM folder_use fu
          WHERE fu.cid = left(t.sku_root,3)
            AND fu.coll = CASE right(t.sku_root,1)
                            WHEN '1' THEN 'stratus' WHEN '2' THEN 'cumulus'
                            WHEN '3' THEN 'cirrus'  WHEN '4' THEN 'nimbus' END
          ORDER BY n DESC, folder ASC LIMIT 1) f ON TRUE
      WHERE t.sku_root = ANY($1::text[])`,
    [skus], 'lot resolve skus')).rows
}

// List every object under the given 2-segment composer folders, paged.
// Returns Map<b2_key, { size, sha1 }>.
async function _lotListB2(folders) {
  const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
  const br = await _b2Retry({ method: 'GET', hostname: apiHost,
    urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
    headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
  const bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
  if (!bucketId) throw new Error('bucket haus-music not found')
  const map = new Map()
  for (const folder of folders) {
    let start = null
    do {
      const pr = new URLSearchParams({ bucketId, prefix: folder.replace(/\/?$/, '/'), maxFileCount: '10000' })
      if (start) pr.set('startFileName', start)
      const lr = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${pr}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'lot list b2')
      for (const f of lr.body.files || []) map.set(f.fileName, { size: f.contentLength, sha1: f.contentSha1 })
      start = lr.body.nextFileName
    } while (start)
  }
  return map
}

// GET /api/b2/verify-lot?lot=<lot folder name>[&base=...][&full=1]
//
// READ ONLY. Writes nothing, uploads nothing. Three-way reconciliation of
// Dropbox <-> B2 <-> mix_stems for one lot, returning a hard verdict.
//
// verdict PASS means, for every audio file in the lot folder:
//   - its SKU exists in titles
//   - the folder name contains that title's text (right song)
//   - an object exists in B2 at the expected key
//   - that object's byte count equals the file on disk
//   - a mix_stems row points at that exact key
// Anything else is FAIL, and every offending file is listed.
//
// Works on an online-only lot: stat reports the true size without the bytes
// being local, so you can set a lot back to online-only and still verify it.
app.get('/api/b2/verify-lot', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const lot = req.query.lot
  if (!lot) return res.json({ ok: false, error: 'need ?lot=<lot folder name>' })
  const full = req.query.full === '1'
  // &record=1 stamps size_bytes / sha1 / source_lot / verified_at onto the
  // matched rows. It is DELIBERATELY gated on the verdict: a lot that does not
  // PASS records nothing, so verified_at can never be a lie.
  const record = req.query.record === '1'
  const BASE = req.query.base || LOT_BASE_DEFAULT
  const cap = a => full ? a : a.slice(0, 20)

  try {
    const lotDir = path.join(BASE, lot)
    if (!fs.existsSync(lotDir)) return res.json({ ok: false, error: `lot folder not found: ${lotDir}` })

    const { songs, cloudOnly, onDisk } = _lotScan(lotDir)
    if (!songs.length) return res.json({ ok: false, error: 'no audio found in that lot' })

    const skus = [...new Set(songs.map(s => s.skuRoot))]
    const resolved = await _lotResolveSkus(skus)
    const byS = new Map(resolved.map(r => [r.sku_root, r]))

    // Every mix_stems row for these SKUs, keyed by b2_key.
    const stemRows = (await _pgRetry(
      `SELECT sku_root, stem_name, filename, b2_key, size_bytes
         FROM mix_stems WHERE sku_root = ANY($1::text[]) AND b2_key IS NOT NULL`,
      [skus], 'verify-lot stems')).rows
    const stemByKey = new Map(stemRows.map(r => [r.b2_key, r]))

    // Fold in folders the database already uses for these SKUs, not just the
    // majority-derived one -- a previous run may have placed them elsewhere.
    const folders = new Set()
    for (const r of resolved) if (r.sibling_key) folders.add(r.sibling_key)
    for (const r of stemRows) folders.add(r.b2_key.split('/').slice(0, 2).join('/'))
    const b2 = await _lotListB2([...folders])
    // Index by the last two path segments once, up front. Looking this up with
    // a linear scan inside the per-file loop was O(files x objects) -- fine for
    // 164 files, awful for a composer folder with thousands of objects, and
    // "it looked hung" has already cost this project an hour once.
    const b2BySuffix = new Map()
    for (const k of b2.keys()) {
      const suf = '/' + k.split('/').slice(-2).join('/')
      if (!b2BySuffix.has(suf)) b2BySuffix.set(suf, k)
    }

    const problems = {
      notInTitles: [], titleMismatch: [], noComposerFolder: [],
      missingFromB2: [], sizeMismatch: [], missingFromDb: [], dbSizeUnrecorded: []
    }
    let expected = 0, okFiles = 0
    const matched = []

    for (const s of songs) {
      const row = byS.get(s.skuRoot)
      if (!row) { problems.notInTitles.push({ folder: s.folder, sku_root: s.skuRoot, files: s.files.length }); continue }
      if (!_lotTitleMatches(s.folder, row.title)) {
        problems.titleMismatch.push({ folder: s.folder, sku_root: s.skuRoot, catalogue_title: row.title })
        continue
      }
      if (!row.sibling_key) { problems.noComposerFolder.push({ folder: s.folder, sku_root: s.skuRoot }); continue }

      for (const f of s.files) {
        expected++
        // Prefer wherever the database already says this file lives.
        const suffix = `/${s.folder}/${f.name}`
        let key = `${row.sibling_key}${suffix}`
        if (!b2.has(key)) {
          const alt = b2BySuffix.get(suffix)
          if (alt) key = alt
        }
        const obj = b2.get(key)
        if (!obj) { problems.missingFromB2.push({ sku_root: s.skuRoot, expected_key: key, size: f.size }); continue }
        if (Number(obj.size) !== Number(f.size)) {
          problems.sizeMismatch.push({ sku_root: s.skuRoot, b2_key: key, b2_size: obj.size, disk_size: f.size })
          continue
        }
        const st = stemByKey.get(key)
        if (!st) { problems.missingFromDb.push({ sku_root: s.skuRoot, b2_key: key, size: f.size }); continue }
        if (st.size_bytes == null) problems.dbSizeUnrecorded.push({ sku_root: s.skuRoot, b2_key: key })
        matched.push({ sku: s.skuRoot, key, size: obj.size, sha1: obj.sha1 })
        okFiles++
      }
    }

    // dbSizeUnrecorded is a WARNING, not a failure: rows created before the
    // size_bytes column existed are incomplete, not wrong.
    const failing = ['notInTitles', 'titleMismatch', 'noComposerFolder',
                     'missingFromB2', 'sizeMismatch', 'missingFromDb']
    const failures = failing.reduce((n, k) => n + problems[k].length, 0)

    // Match on sku_root AND b2_key, never b2_key alone: 29 keys in the
    // catalogue are legitimately pointed at by two different SKUs, so a
    // key-only UPDATE would stamp somebody else's row.
    let recorded = 0
    if (record && failures === 0 && matched.length) {
      for (let i = 0; i < matched.length; i += 500) {
        const b = matched.slice(i, i + 500)
        const r = await _pgRetry(
          `UPDATE mix_stems m
              SET size_bytes = v.size, sha1 = v.sha1,
                  source_lot = $5, verified_at = now()
             FROM unnest($1::text[], $2::text[], $3::bigint[], $4::text[])
                    AS v(sku, key, size, sha1)
            WHERE m.sku_root = v.sku AND m.b2_key = v.key`,
          [b.map(x => x.sku), b.map(x => x.key), b.map(x => x.size),
           b.map(x => x.sha1), lot], `verify-lot record ${i}`)
        recorded += r.rowCount || 0
      }
    }

    // The dbSizeUnrecorded warnings were collected BEFORE the record step, so
    // once recording has filled those columns they are stale by definition.
    // Reporting 180 recorded alongside 164 "unrecorded" is just confusing.
    if (recorded > 0) problems.dbSizeUnrecorded = []

    res.json({
      ok: true, lot,
      verdict: failures === 0 ? 'PASS' : 'FAIL',
      recorded: record ? recorded : undefined,
      recordSkipped: record && failures > 0 ? 'lot did not PASS - nothing recorded' : undefined,
      counts: {
        songFolders: songs.length, localFiles: onDisk + cloudOnly,
        cloudOnly, filesExpected: expected, filesFullyVerified: okFiles,
        failures, warnings: problems.dbSizeUnrecorded.length
      },
      problems: Object.fromEntries(Object.entries(problems)
        .filter(([, v]) => v.length)
        .map(([k, v]) => [k, { count: v.length, sample: cap(v) }])),
      composerFolders: [...folders],
      note: failures === 0
        ? 'PASS - every audio file in this lot is in B2 at the right size with a mix_stems row pointing at it.'
        : 'FAIL - see problems. Do NOT mark this lot done.'
    })
  } catch (e) {
    console.error('[verify-lot]', e)
    res.json({ ok: false, error: e.message })
  }
})

// GET /api/b2/upload-lot
//   ?lot=<lot folder name>   REQUIRED
//   ?dryRun=1 (DEFAULT) | ?dryRun=0 | ?limit=N | ?base=<override base folder>
//
// Uploads one lot from "4. SKU but not tagged" to B2. ONE LOT AT A TIME on
// purpose: 30 lots, ~3 GB each, 91.2 GB total. Doing it in 3 GB bites means we
// never need 91 GB resident, Dropbox is never asked to materialise everything
// at once, and a bad lot costs one lot rather than a day.
//
// THE CLOUD-ONLY GUARD IS THE WHOLE POINT. On 2026-09-10 all 6,808 files in
// that folder were online-only: macOS reports the full size with ZERO BLOCKS.
// Reading one gives you a placeholder, and that is exactly how the August
// backfill uploaded thousands of stubs. fs.Stats.blocks === 0 means the bytes
// are not on this machine. We REFUSE the lot rather than upload a stub.
//
// Composer folder is DERIVED, never constructed: we find an existing B2 key for
// the same composer in the same collection and reuse its folder prefix. The 92
// stray root keys last week came from constructing that path.
const fsp = fs.promises
app.get('/api/b2/upload-lot', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const lot = req.query.lot
  if (!lot) return res.json({ ok: false, error: 'need ?lot=<lot folder name>' })
  const dryRun = req.query.dryRun !== '0'
  const limit  = parseInt(req.query.limit || '0') || 0
  const BASE = req.query.base || path.join(os.homedir(),
    'Library/CloudStorage/Dropbox/2. COLLECTION UPLOADER/4. SKU but not tagged')
  const AUDIO = /\.(wav|mp3|aif|aiff)$/i
  const COLL = { '1': 'stratus', '2': 'cumulus', '3': 'cirrus', '4': 'nimbus' }

  try {
    const lotDir = path.join(BASE, lot)
    if (!fs.existsSync(lotDir)) return res.json({ ok: false, error: `lot folder not found: ${lotDir}` })

    // Collect song folders and their audio, and check what is actually on disk.
    const songs = []
    let cloudOnly = 0, onDisk = 0, cloudBytes = 0
    for (const entry of fs.readdirSync(lotDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const songDir = path.join(lotDir, entry.name)
      const files = []
      const walk = d => {
        for (const f of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, f.name)
          if (f.isDirectory()) { walk(full); continue }
          if (!AUDIO.test(f.name)) continue
          const st = fs.statSync(full)
          // blocks === 0 -> Dropbox online-only placeholder. NOT real bytes.
          if (st.blocks === 0) { cloudOnly++; cloudBytes += st.size }
          else onDisk++
          files.push({ path: full, name: f.name, size: st.size, blocks: st.blocks })
        }
      }
      walk(songDir)
      if (!files.length) continue
      songs.push({ folder: entry.name, skuRoot: entry.name.split('_')[0], files })
    }

    if (cloudOnly > 0) {
      return res.json({ ok: false, cloudOnly: true, lot,
        error: `${cloudOnly} of ${cloudOnly + onDisk} audio files in this lot are ONLINE-ONLY ` +
               `(${(cloudBytes / 1e9).toFixed(1)} GB). Reading them would upload placeholders, not audio. ` +
               `In Finder, right-click this lot folder and choose "Make Available Offline", wait for it to ` +
               `finish, then run this again.`,
        songFolders: songs.length })
    }
    if (!songs.length) return res.json({ ok: false, error: 'no audio found in that lot' })

    // Resolve each SKU: composer folder DERIVED from an existing B2 key.
    const skus = [...new Set(songs.map(s => s.skuRoot))]
    // Pick the composer folder the catalogue ACTUALLY USES MOST for this composer
    // and collection -- not just any existing key. B2 contains strays: e.g.
    // nimbus/C32_Hugo McLaughlin_NIMBUS has 19 objects while
    // nimbus/C32b_Hugo McLaughlin_NIMBUS has 5, left by an earlier bad run. An
    // unordered LIMIT 1 picked the stray and would have uploaded 164 files into
    // it -- the same mistake that produced the 92 stray root keys last week.
    // Majority wins, and we return the count so a human can sanity-check it.
    const known = (await _pgRetry(
      `WITH folder_use AS (
         SELECT left(m.sku_root,3) AS cid,
                split_part(m.b2_key,'/',1) AS coll,
                split_part(m.b2_key,'/',1) || '/' || split_part(m.b2_key,'/',2) AS folder,
                count(*) AS n
           FROM mix_stems m
          WHERE m.b2_key IS NOT NULL AND m.b2_key LIKE '%/%/%'
          GROUP BY 1,2,3
       )
       SELECT t.sku_root, t.title,
              f.folder AS sibling_key, f.n AS folder_objects
         FROM titles t
         LEFT JOIN LATERAL (
           SELECT folder, n FROM folder_use fu
            WHERE fu.cid = left(t.sku_root,3)
              AND fu.coll = CASE right(t.sku_root,1)
                              WHEN '1' THEN 'stratus' WHEN '2' THEN 'cumulus'
                              WHEN '3' THEN 'cirrus'  WHEN '4' THEN 'nimbus' END
            ORDER BY n DESC, folder ASC
            LIMIT 1) f ON TRUE
        WHERE t.sku_root = ANY($1::text[])`,
      [skus], 'upload-lot skus')).rows
    const byS = new Map(known.map(r => [r.sku_root, r]))

    const plan = [], skipped = []
    for (const s of songs) {
      const row = byS.get(s.skuRoot)
      if (!row) { skipped.push({ folder: s.folder, why: 'sku_root not in titles' }); continue }
      // TITLE CROSS-CHECK. Trusting the SKU off the folder name alone lets a
      // typo that lands on a DIFFERENT real title upload that audio under the
      // wrong song, and every other check still passes. Six such
      // mis-attachments were already in mix_stems on 2026-09-11.
      if (!_lotTitleMatches(s.folder, row.title)) {
        skipped.push({ folder: s.folder, sku_root: s.skuRoot, catalogue_title: row.title,
                       why: `folder name does not contain the catalogue title for ${s.skuRoot}` })
        continue
      }
      const digit = s.skuRoot.slice(-1)
      const collection = COLL[digit]
      if (!collection) { skipped.push({ folder: s.folder, why: `album digit "${digit}" is not 1-4` }); continue }
      if (!row.sibling_key) { skipped.push({ folder: s.folder, why: 'no existing B2 folder for this composer/collection to derive from' }); continue }
      const composerFolder = row.sibling_key   // already the 2-segment folder
      for (const f of s.files) {
        plan.push({ sku_root: s.skuRoot, local: f.path, size: f.size,
                    b2_key: `${composerFolder}/${s.folder}/${f.name}` })
      }
    }

    const todo = limit ? plan.slice(0, limit) : plan
    const result = { uploaded: 0, failed: 0, bytes: 0 }
    const failures = []

    // A SKIPPED FOLDER IS A HUMAN DECISION, NOT A FOOTNOTE. Lot 1 returned two
    // skips inside ok:true and they were caught only because someone happened
    // to read the JSON. Nobody reads the JSON on lot 17. Refuse the lot.
    if (skipped.length && req.query.allowSkips !== '1') {
      return res.json({ ok: false, lot, blocked: 'skipped folders',
        error: `${skipped.length} of ${songs.length} song folders cannot be placed. ` +
               `Fix the folder names, or add &allowSkips=1 to deliberately upload the rest without them.`,
        songFolders: songs.length, wouldUpload: todo.length, skipped })
    }

    if (!dryRun) {
      const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const br = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
      const bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
      if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

      // Ask B2 what is ALREADY here, once, so a re-run does not re-send gigabytes.
      // On 2026-09-10 a full run appeared to hang for an hour; it had re-uploaded
      // the same first files. Idempotence makes interrupting this safe.
      const present = new Map()
      for (const folder of new Set(todo.map(t => t.b2_key.split('/').slice(0,2).join('/') + '/'))) {
        let start = null
        do {
          const pr = new URLSearchParams({ bucketId, prefix: folder, maxFileCount: '10000' })
          if (start) pr.set('startFileName', start)
          const lr = await _b2Retry({ method: 'GET', hostname: apiHost,
            urlPath: `/b2api/v3/b2_list_file_names?${pr}`,
            headers: { 'Authorization': b2Auth.authorizationToken } }, 'list existing')
          for (const f of lr.body.files || []) present.set(f.fileName, f.contentLength)
          start = lr.body.nextFileName
        } while (start)
      }

      let idx = 0
      for (const w of todo) {
        idx++
        try {
          if (present.get(w.b2_key) === w.size) {
            result.skippedAlreadyThere = (result.skippedAlreadyThere || 0) + 1
            continue
          }
          // ASYNC read. readFileSync blocked the whole event loop for every file --
          // up to 30 MB each -- while intake was running ffmpeg through the SAME
          // single-threaded server. That is what made this crawl.
          const buf = await fsp.readFile(w.local)
          console.log(`[upload-lot] ${idx}/${todo.length} ${(w.size/1e6).toFixed(1)}MB ${w.b2_key.split('/').pop()}`)
          if (buf.length !== w.size || buf.length < 1024) {
            result.failed++; failures.push({ key: w.b2_key, error: `read ${buf.length}, expected ${w.size}` }); continue
          }
          const up = await _b2Retry({ method: 'POST', hostname: apiHost,
            urlPath: '/b2api/v3/b2_get_upload_url',
            headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
            body: { bucketId } }, 'get upload url')
          if (up.status !== 200) { result.failed++; failures.push({ key: w.b2_key, error: `upload url HTTP ${up.status}` }); continue }
          const host   = up.body.uploadUrl.replace(/^https?:\/\//, '').split('/')[0]
          const upPath = up.body.uploadUrl.replace(/^https?:\/\/[^/]+/, '')
          const sha1   = crypto.createHash('sha1').update(buf).digest('hex')
          const put = await _b2Retry({ method: 'POST', hostname: host, urlPath: upPath,
            headers: { 'Authorization': up.body.authorizationToken,
                       'X-Bz-File-Name': w.b2_key.split('/').map(encodeURIComponent).join('/'),
                       'Content-Type': 'b2/x-auto', 'X-Bz-Content-Sha1': sha1,
                       'Content-Length': buf.length },
            body: buf, isBuffer: true }, `upload ${w.b2_key}`)
          const pb = Buffer.isBuffer(put.body) ? JSON.parse(put.body.toString()) : put.body
          if (put.status !== 200)         { result.failed++; failures.push({ key: w.b2_key, error: pb?.message || `HTTP ${put.status}` }); continue }
          if (pb.contentLength !== w.size) { result.failed++; failures.push({ key: w.b2_key, error: `B2 stored ${pb.contentLength}, expected ${w.size}` }); continue }
          result.uploaded++; result.bytes += w.size
        } catch (e) { result.failed++; failures.push({ key: w.b2_key, error: e.message }) }
      }
    }

    res.json({ ok: true, dryRun, lot,
      songFolders: songs.length, filesOnDisk: onDisk, cloudOnly,
      wouldUpload: todo.length, totalGB: +(todo.reduce((a, x) => a + x.size, 0) / 1e9).toFixed(2),
      skipped: skipped.length, skippedSample: skipped.slice(0, 8),
      result, failures: failures.slice(0, 10),
      composerFolders: [...new Set(plan.map(x => x.b2_key.split('/').slice(0,2).join('/')))]
        .map(f => ({ folder: f, backedByObjects: (known.find(k => k.sibling_key === f) || {}).folder_objects })),
      sample: todo.slice(0, 5).map(x => ({ sku_root: x.sku_root, b2_key: x.b2_key, size: x.size })),
      // NEVER suggest a cohort filter here. The lot name does not predict the
      // cohort -- every title in SOHO4_09_EDM(EX) turned out to be
      // filemaker_migration_partial -- and filtering returns titlesWithAudio 0,
      // which looks exactly like a failed upload. Cost an hour on 2026-09-10.
      next: (() => {
        const L = encodeURIComponent(lot)
        return dryRun
          ? `add &dryRun=0 to upload, then /api/b2/create-stems?lot=${L}&dryRun=1`
          : `now /api/b2/create-stems?lot=${L}&dryRun=0, then /api/b2/verify-lot?lot=${L}&record=1`
      })() })
  } catch (e) {
    console.error('[upload-lot]', e)
    res.json({ ok: false, error: e.message })
  }
})

// ─── Recover broken B2 objects from the Dropbox archive ─────────────────────
// Replaces /api/b2/start-recovery, removed 2026-09-04. That endpoint was broken:
// it uploaded to `${collection}/${composer}/${filename}` -- missing the SKU/title
// folder -- never updated mix_stems, sent no X-Bz-Content-Sha1 (B2 requires it),
// and passed the key raw in X-Bz-File-Name, which breaks on the spaces and
// apostrophes these keys are full of. It also read a work list from a CSV frozen
// on 2026-08-10.
//
// This works from live state and from ONE fact: the Dropbox archive mirrors the
// B2 layout, so `nimbus/R48_X_NIMBUS/SKU_Title/f.wav` lives at
// `/4. ARCHIVE_Nimbus/R48_X_NIMBUS/SKU_Title/f.wav`. Exactly one candidate per
// row -- nothing is constructed or guessed.
//
// Because the file is uploaded to the b2_key the row ALREADY has, there is no
// database write at all, and a re-run naturally skips whatever is now healthy.
// Dry run unless ?dryRun=0.  ?limit=N to do a small batch first.
app.get('/api/b2/recover-broken', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.query.dryRun !== '0'
  const limit  = parseInt(req.query.limit || '0') || 0
  const STUB_LIMIT = 1024
  try {
    let dbxToken
    try { dbxToken = await _dropboxToken() }
    catch (e) { return res.json({ ok: false, error: e.message }) }

    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const br = await _b2Retry({ method: 'GET', hostname: apiHost,
      urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
      headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
    const bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    // Bucket listing first, Postgres immediately before use.
    const sizeOf = new Map()
    let pages = 0, startFileName = null
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `recover page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) sizeOf.set(f.fileName, f.contentLength)
      startFileName = r.body.nextFileName
      pages++
    } while (startFileName && pages < 200)

    const rows = (await _pgRetry(
      `SELECT mix_stem_id, sku_root, filename, b2_key
         FROM mix_stems WHERE b2_key IS NOT NULL`, [], 'recover-broken rows')).rows

    // Two possible sources, tried in this order. Both are DERIVED from the row's own
    // b2_key -- verified 2026-09-04 that the folder and filename segments match the
    // Dropbox tree exactly (11 of 11 for R11a6994).
    //   uploader: the pending SOHO material, never uploaded to B2
    //             /2. COLLECTION UPLOADER/2. ATMOS_Shipping/MIGRATE/<song folder>/<file>
    //   archive:  the old archive account, which mirrors the B2 layout
    //             /4. ARCHIVE_Nimbus/<composer folder>/<song folder>/<file>
    const MIGRATE_ROOT = '/2. COLLECTION UPLOADER/2. ATMOS_Shipping/MIGRATE'
    const work = [], unmappable = []
    for (const r of rows) {
      const size = sizeOf.get(r.b2_key)
      if (size !== undefined && size >= STUB_LIMIT) continue        // healthy
      const parts = String(r.b2_key).split('/')
      if (parts.length < 4) { unmappable.push({ ...r, reason: `b2_key has only ${parts.length} segments` }); continue }
      const songFolder = parts[2], fileName = parts.slice(3).join('/')
      const candidates = [{ account: 'uploader', path: `${MIGRATE_ROOT}/${songFolder}/${fileName}` }]
      const dir = ARCHIVE_ALBUM_DIRS[parts[0].toLowerCase()]
      if (dir) candidates.push({ account: 'archive', path: '/' + dir + '/' + parts.slice(1).join('/') })
      if (!candidates.length) { unmappable.push({ ...r, reason: `no source mapping for "${parts[0]}"` }); continue }
      work.push({ ...r, currentSize: size === undefined ? null : size, candidates })
    }

    const todo = limit ? work.slice(0, limit) : work
    const results = { present: 0, absentInDropbox: 0, tooSmallInDropbox: 0,
                      uploaded: 0, failed: 0 }
    const bySource = {}
    const absent = [], failures = [], ready = []

    for (const w of todo) {
      // Metadata first, per candidate: never download to discover a file is not there.
      let hit = null, tried = []
      for (const c of w.candidates) {
        const meta = await _b2Retry({
          method: 'POST', hostname: 'api.dropboxapi.com', urlPath: '/2/files/get_metadata',
          headers: await _dropboxHeaders(c.account, { 'Content-Type': 'application/json' }),
          body: { path: c.path }
        }, `meta ${c.account} ${w.filename}`).catch(e => ({ status: 0, body: { error_summary: e.message } }))
        if (meta.status === 200 && meta.body.size >= STUB_LIMIT) { hit = { ...c, size: meta.body.size }; break }
        tried.push(`${c.account}: ${meta.status === 200 ? meta.body.size + ' bytes' : (meta.body?.error_summary || 'HTTP ' + meta.status)}`)
      }
      if (!hit) {
        results.absentInDropbox++
        absent.push({ sku: w.sku_root, key: w.b2_key, tried })
        continue
      }
      w.account = hit.account
      w.dbxPath = hit.path
      const dbxSize = hit.size
      results.present++
      if (dryRun) bySource[w.account] = (bySource[w.account] || 0) + 1
      if (dryRun) { if (ready.length < 20) ready.push({ sku: w.sku_root, source: w.account, dbxSize, key: w.b2_key }); continue }
      bySource[w.account] = (bySource[w.account] || 0) + 1

      try {
        const dl = await _b2Retry({
          method: 'POST', hostname: 'content.dropboxapi.com', urlPath: '/2/files/download',
          headers: await _dropboxHeaders(w.account || 'archive',
                     { 'Dropbox-API-Arg': JSON.stringify({ path: w.dbxPath }) }),
          isBuffer: true
        }, `download ${w.filename}`)
        if (dl.status !== 200 || !Buffer.isBuffer(dl.body) || dl.body.length !== dbxSize) {
          results.failed++
          failures.push({ sku: w.sku_root, key: w.b2_key,
                          error: `download gave ${Buffer.isBuffer(dl.body) ? dl.body.length : 'non-buffer'}, expected ${dbxSize}` })
          continue
        }

        const up = await _b2Retry({ method: 'POST', hostname: apiHost,
          urlPath: '/b2api/v3/b2_get_upload_url',
          headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
          body: { bucketId } }, 'get upload url')
        if (up.status !== 200) { results.failed++; failures.push({ sku: w.sku_root, key: w.b2_key, error: `upload url HTTP ${up.status}` }); continue }

        const host = up.body.uploadUrl.replace(/^https?:\/\//, '').split('/')[0]
        const upPath = up.body.uploadUrl.replace(/^https?:\/\/[^/]+/, '')
        const sha1 = crypto.createHash('sha1').update(dl.body).digest('hex')
        // Percent-encode each segment: these keys contain spaces and apostrophes.
        const encodedName = String(w.b2_key).split('/').map(encodeURIComponent).join('/')

        const put = await _b2Retry({
          method: 'POST', hostname: host, urlPath: upPath,
          headers: {
            'Authorization': up.body.authorizationToken,
            'X-Bz-File-Name': encodedName,
            'Content-Type': 'b2/x-auto',
            'X-Bz-Content-Sha1': sha1,
            'Content-Length': dl.body.length
          },
          body: dl.body, isBuffer: true
        }, `upload ${w.filename}`)

        const putBody = Buffer.isBuffer(put.body) ? JSON.parse(put.body.toString()) : put.body
        if (put.status !== 200) { results.failed++; failures.push({ sku: w.sku_root, key: w.b2_key, error: putBody?.message || `upload HTTP ${put.status}` }); continue }
        if (putBody.contentLength !== dbxSize) {
          results.failed++
          failures.push({ sku: w.sku_root, key: w.b2_key, error: `B2 stored ${putBody.contentLength}, expected ${dbxSize}` })
          continue
        }
        results.uploaded++
        if (results.uploaded % 25 === 0) console.log(`[recover] ${results.uploaded}/${todo.length} uploaded`)
      } catch (e) {
        results.failed++
        failures.push({ sku: w.sku_root, key: w.b2_key, error: e.message })
      }
    }

    let reportPath = null
    try {
      reportPath = path.join(__dirname, `b2-recover-${Date.now()}.json`)
      fs.writeFileSync(reportPath, JSON.stringify({ generated: new Date().toISOString(),
        dryRun, counts: { broken: work.length, attempted: todo.length, ...results,
                          unmappable: unmappable.length },
        absent, failures, unmappable }, null, 2))
    } catch (e) { console.warn('[recover] could not write report:', e.message) }

    console.log(`[recover] ${dryRun ? 'DRY RUN' : 'DONE'} — broken ${work.length}, in archive ${results.present}, absent ${results.absentInDropbox}, uploaded ${results.uploaded}, failed ${results.failed}`)
    res.json({ ok: true, dryRun,
      counts: { broken: work.length, attempted: todo.length, ...results, unmappable: unmappable.length, bySource },
      remaining: work.length - todo.length, reportPath,
      readySample: ready, absentSample: absent.slice(0, 10), failures: failures.slice(0, 10) })
  } catch (e) {
    console.error('[recover] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// Which Dropbox account is a token actually on, and does it have a team space?
// If root_info.root_namespace_id differs from home_namespace_id the account is a
// TEAM member: the API defaults to the PERSONAL namespace and the team folders are
// invisible until a Dropbox-API-Path-Root header is sent. That is the likely reason
// /2. COLLECTION UPLOADER looked almost empty through the API on 4 Sep while Finder
// showed it full.
// Team accounts: the API defaults to the member's PERSONAL namespace, which for
// hausteam@hausmusic.com is an OLD directory tree -- /2. COLLECTION UPLOADER there
// holds only MISC while Finder shows the real, current folders. The live files are
// in the TEAM namespace, reachable only by sending Dropbox-API-Path-Root. Discovered
// 2026-09-04 by listing the same path two ways and not believing the first answer.
// root_info is fetched once per account and cached; false means "not a team account,
// no header needed".
const _dbxRoot = { archive: null, uploader: null }
async function _dropboxHeaders(account = 'archive', extra = {}) {
  const token = await _dropboxToken(account)
  if (_dbxRoot[account] === null) {
    const r = await _b2Retry({
      method: 'POST', hostname: 'api.dropboxapi.com', urlPath: '/2/users/get_current_account',
      headers: { 'Authorization': `Bearer ${token}` }
    }, `root ${account}`)
    const ri = r.status === 200 ? r.body?.root_info : null
    _dbxRoot[account] = (ri && ri.root_namespace_id && ri.root_namespace_id !== ri.home_namespace_id)
      ? ri.root_namespace_id : false
    console.log(_dbxRoot[account]
      ? `[dropbox] ${account} is a team account — using team root namespace ${_dbxRoot[account]}`
      : `[dropbox] ${account} has no separate team namespace`)
  }
  const h = { 'Authorization': `Bearer ${token}`, ...extra }
  if (_dbxRoot[account]) h['Dropbox-API-Path-Root'] = JSON.stringify({ '.tag': 'root', root: String(_dbxRoot[account]) })
  return h
}

app.get('/api/dropbox/whoami', async (req, res) => {
  try {
    const account = req.query.account === 'uploader' ? 'uploader' : 'archive'
    const r = await _b2Retry({
      method: 'POST', hostname: 'api.dropboxapi.com', urlPath: '/2/users/get_current_account',
      headers: { 'Authorization': `Bearer ${await _dropboxToken(account)}` }
    }, `whoami ${account}`)
    if (r.status !== 200) return res.json({ ok: false, account, error: r.body?.error_summary || `HTTP ${r.status}` })
    const b = r.body
    res.json({ ok: true, account,
      email: b.email, name: b.name?.display_name, accountId: b.account_id,
      accountType: b.account_type?.['.tag'], teamName: b.team?.name || null,
      rootInfo: b.root_info,
      needsPathRoot: !!(b.root_info && b.root_info.root_namespace_id !== b.root_info.home_namespace_id) })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Ask Dropbox WHERE a file is, instead of deriving a path and hoping. Added
// 2026-09-04 when the API and Finder disagreed about /2. COLLECTION UPLOADER and
// neither the wrong-account nor the team-namespace theory explained it.
// ?q=<filename>&account=uploader|archive
app.get('/api/dropbox/find', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim()
    if (!q) return res.json({ ok: false, error: 'pass ?q=<filename or fragment>' })
    const account = req.query.account === 'uploader' ? 'uploader' : 'archive'
    const r = await _b2Retry({
      method: 'POST', hostname: 'api.dropboxapi.com', urlPath: '/2/files/search_v2',
      headers: await _dropboxHeaders(account, { 'Content-Type': 'application/json' }),
      body: { query: q, options: { max_results: 20, filename_only: true } }
    }, `find ${q}`)
    if (r.status !== 200) return res.json({ ok: false, account, error: r.body?.error_summary || `HTTP ${r.status}` })
    const hits = (r.body.matches || []).map(m => {
      const md = m.metadata?.metadata || m.metadata
      return { path: md?.path_display, size: md?.size, type: md?.['.tag'] }
    })
    res.json({ ok: true, account, query: q, count: hits.length, hits })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Plain Dropbox directory listing, for working out the archive's real shape
// rather than assuming it mirrors B2. ?path=/4. ARCHIVE_Nimbus  (empty = root)
app.get('/api/dropbox/ls', async (req, res) => {
  try {
    const p = req.query.path === undefined ? '' : String(req.query.path)
    const account = req.query.account === 'uploader' ? 'uploader' : 'archive'
    // MUST paginate. Dropbox returns has_more with a cursor and will happily hand
    // back a partial first page -- that is why /2. COLLECTION UPLOADER appeared to
    // contain only MISC on 2026-09-04, and why the derived path looked wrong when it
    // was right all along. Follow the cursor to exhaustion.
    const entries = []
    let cursor = null, pages = 0
    do {
      const r = cursor
        ? await _b2Retry({
            method: 'POST', hostname: 'api.dropboxapi.com', urlPath: '/2/files/list_folder/continue',
            headers: await _dropboxHeaders(account, { 'Content-Type': 'application/json' }),
            body: { cursor }
          }, `ls cont ${account}`)
        : await _b2Retry({
            method: 'POST', hostname: 'api.dropboxapi.com', urlPath: '/2/files/list_folder',
            headers: await _dropboxHeaders(account, { 'Content-Type': 'application/json' }),
            body: { path: p, limit: 2000 }
          }, `ls ${account} ${p || '/'}`)
      if (r.status !== 200) return res.json({ ok: false, account, path: p, error: r.body?.error_summary || `HTTP ${r.status}` })
      for (const e of r.body.entries || []) entries.push({ type: e['.tag'], name: e.name, size: e.size })
      cursor = r.body.has_more ? r.body.cursor : null
      pages++
    } while (cursor && pages < 100)
    res.json({ ok: true, account, path: p, pages, complete: !cursor, count: entries.length, entries })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ─── CORRECTIONS matcher (READ ONLY) ────────────────────────────────────────
// The 981 broken stems (170 SKUs) are lots that went through the code that lied
// about success. Composers re-sent the audio into 2. ATMOS_Shipping/CORRECTIONS
// under their own naming: 161 folders, 952 audio files, REAL bytes on disk (not
// Dropbox placeholders).
//
// This matches those files to the existing broken mix_stems rows. It writes
// NOTHING. Uploading, if approved, goes to the b2_key each row ALREADY has, so
// there is never a new SKU and never a database write.
//
// It refuses at SONG granularity: if any file in a folder is uncertain, the whole
// song is quarantined. Half-matching a song is the worst outcome — one wrong stem
// inside an otherwise correct track is the least visible kind of wrong.

// Strict sibling of detectStemName(). The one in index.html RETURNS 'FULL' for
// anything it does not recognise, so `..._LongSting.wav` silently becomes the full
// mix. Here an unknown role returns null and quarantines the song.
function _roleOfSegment(v) {
  if (/^NODNB$/.test(v))       return 'NoDNB'
  if (/^DNB$/.test(v))         return 'DNB'
  if (/^ALT[A-Z]?$/.test(v))   return v === 'ALT' ? 'ALT' : 'ALT' + v.slice(3).toLowerCase()
  if (/^BUMPER[A-Z]?$/.test(v))return v === 'BUMPER' ? 'BUMPER' : 'BUMPER' + v.slice(6).toLowerCase()
  if (/^STINGA$/.test(v))      return 'STINGa'
  if (/^STING$/.test(v))       return 'STING'
  if (/^NODRUMS?$/.test(v))    return 'NoDrums'
  if (/^NOVOX$/.test(v))       return 'NoVox'
  if (/^NOLEAD$/.test(v))      return 'NoLead'
  if (/^PIANO$/.test(v))       return 'PIANO'
  if (/^GUITARS?$/.test(v))    return 'GUITARS'
  if (/^(FULL|FULLMIX)[A-Z]?$/.test(v)) return 'FULL'
  return null
}
// Composers put the role ANYWHERE in the name, not only at the end:
//   HAUS_S86b_Everything's Bigger In Texas_A_ALT_TEX HEARTLAND.wav
// so scan every underscore segment. Segments must match a role token EXACTLY,
// which preserves the fix that stopped "StingRay" being read as STING.
// Unknown -> null, which quarantines the song. It never assumes FULL, unlike
// detectStemName() in index.html, which returns 'FULL' for anything unrecognised
// and is therefore mislabelling odd stems during normal intake too.
function _stemRoleStrict(filename) {
  const base = String(filename).replace(/\.[^.]+$/, '')
  const segs = base.split('_').map(x => x.trim().toUpperCase()).filter(Boolean)
  const hits = []
  for (const v of segs) { const r = _roleOfSegment(v); if (r) hits.push(r) }
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) return hits[hits.length - 1]   // e.g. ..._ALT_..._STING
  return null
}

const _ext = f => (String(f).match(/\.([^.]+)$/) || [,''])[1].toLowerCase()
const _norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
function _titleScore(a, b) {
  const x = _norm(a), y = _norm(b)
  if (!x || !y) return 0
  if (x === y) return 3
  if (x.includes(y) || y.includes(x)) return 2
  const ta = new Set(String(a).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2))
  const tb = new Set(String(b).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2))
  if (!ta.size || !tb.size) return 0
  let hit = 0; for (const w of ta) if (tb.has(w)) hit++
  const ratio = hit / Math.min(ta.size, tb.size)
  return ratio >= 0.75 ? 1 : 0
}

function _correctionsRoot() {
  for (const b of ['1. COLLECTION UPLOADER', '2. COLLECTION UPLOADER', 'COLLECTION UPLOADER']) {
    const p = path.join(os.homedir(), 'Library/CloudStorage/Dropbox', b, '2. ATMOS_Shipping/CORRECTIONS')
    if (fs.existsSync(p)) return p
  }
  return null
}

app.get('/api/corrections/match', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const STUB_LIMIT = 1024
  try {
    const root = _correctionsRoot()
    if (!root) return res.json({ ok: false, error: 'CORRECTIONS folder not found under any COLLECTION UPLOADER variant' })

    // 1. Which rows are actually broken (object missing or a stub in B2).
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const br = await _b2Retry({ method: 'GET', hostname: apiHost,
      urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
      headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
    const bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    const sizeOf = new Map()
    let pages = 0, startFileName = null
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `match page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) sizeOf.set(f.fileName, f.contentLength)
      startFileName = r.body.nextFileName; pages++
    } while (startFileName && pages < 200)

    const rows = (await _pgRetry(
      `SELECT ms.mix_stem_id, ms.sku_root, ms.filename, ms.b2_key, t.title, t.key AS song_key
         FROM mix_stems ms LEFT JOIN titles t ON t.sku_root = ms.sku_root
        WHERE ms.b2_key IS NOT NULL`, [], 'corrections broken rows')).rows

    // Track EVERY song, not just broken ones. A folder whose song is already
    // healthy is "nothing to do", not "unmatched" -- e.g. R48a_FALLEN PRIDE is
    // R48a4004, one of the 92 relocated and fixed on 2026-09-04.
    const bySku = new Map()
    for (const r of rows) {
      if (!bySku.has(r.sku_root)) bySku.set(r.sku_root, { sku: r.sku_root, title: r.title, key: r.song_key, stems: [], broken: [] })
      const e = bySku.get(r.sku_root)
      const st = { mix_stem_id: r.mix_stem_id, filename: r.filename, b2_key: r.b2_key, role: _stemRoleStrict(r.filename) }
      e.stems.push(st)
      const sz = sizeOf.get(r.b2_key)
      if (!(sz !== undefined && sz >= STUB_LIMIT)) e.broken.push(st)
    }
    const allSongs = [...bySku.values()]
    const brokenSkus = allSongs.filter(x => x.broken.length)

    // 2. Walk CORRECTIONS.
    const confident = [], ambiguous = [], unmatched = [], alreadyFine = []
    const only = req.query.folder ? String(req.query.folder) : null
    const limitSongs = parseInt(req.query.limit || '0') || 0
    for (const folder of fs.readdirSync(root, { withFileTypes: true })) {
      if (!folder.isDirectory()) continue
      if (only && folder.name !== only) continue
      const fdir = path.join(root, folder.name)
      const files = fs.readdirSync(fdir).filter(f => /\.(wav|mp3|aif|aiff)$/i.test(f))
      if (!files.length) { unmatched.push({ folder: folder.name, reason: 'no audio files' }); continue }

      const stripped = folder.name.replace(/^HAUS[_ ]/i, '')
      const pm = stripped.match(/^([A-Za-z]\d{2})([a-z]?)[_ ]+(.*)$/)
      const prefix = pm ? pm[1].toUpperCase() : null
      const folderTitle = pm ? pm[3] : stripped

      const pool = prefix
        ? allSongs.filter(s => s.sku.slice(0, 3).toUpperCase() === prefix)
        : allSongs
      if (!pool.length) { unmatched.push({ folder: folder.name, prefix, reason: prefix ? `no songs at all for composer ${prefix}` : 'no composer prefix in folder name' }); continue }

      const scored = pool.map(s => ({ s, score: _titleScore(folderTitle, s.title) })).filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
      if (!scored.length) { unmatched.push({ folder: folder.name, prefix, folderTitle, candidatesConsidered: pool.length, reason: 'no title match among this composer broken songs' }); continue }
      // Break ties by SPECIFICITY: the longest matching title wins, because it
      // explains more of the folder name. Folder names carry tags (-CLT,
      // _Asharpm_CTYEDM) so an exact match is rare and nearly everything scored as
      // "one contains the other" -- where `Secrets` tied with `Buffet Of Secrets`.
      // All 22 ties were obvious to a human; the scorer just never asked which match
      // was more specific.
      scored.sort((a, b) => (b.score - a.score) || (_norm(b.s.title).length - _norm(a.s.title).length))
      const best = scored[0]
      const tied = scored.filter(x => x.score === best.score && _norm(x.s.title).length === _norm(best.s.title).length)
      if (tied.length > 1) {
        ambiguous.push({ folder: folder.name, prefix, folderTitle, reason: 'multiple songs match the title equally well',
                         candidates: tied.map(x => ({ sku: x.s.sku, title: x.s.title })) }); continue
      }

      // 3. Map files to stem rows by role. Any unknown role, unmatched role, or
      //    collision quarantines the whole song.
      const song = best.s
      if (!song.broken.length) {
        alreadyFine.push({ folder: folder.name, sku: song.sku, dbTitle: song.title, files: files.length,
                           note: 'song has no broken stems — nothing to upload' })
        continue
      }
      // Map against ALL of the song's stems, not just the broken ones. A composer
      // re-sends the WHOLE song, so files matching healthy stems are simply nothing
      // to do -- treating them as problems quarantined otherwise-perfect songs.
      // Match against THE SONG'S OWN ROLES, not a hardcoded list. The catalogue's
      // real vocabulary is far wider than any list I would maintain -- `30` (the
      // 30-second cut, 5,699 stems), STINGb, BUMPERb/c, ALTb/c, DRUMS, PERC,
      // NoSynths, NoStrings, GUITARS, plus case variants (DnB, Full, NODRUMS).
      // Comparing a composer's token against the roles THIS SKU actually has is
      // derived rather than invented, and handles all of them at once, including
      // 'ALT a' -> ALTa (space) and every casing.
      const _rk = t => String(t).toUpperCase().replace(/[^A-Z0-9]/g, '')
      // Rulings from Erik, 2026-09-08. Deliberately narrow: aliases for tokens the
      // catalogue does NOT contain, not a general fuzzy matcher.
      const ROLE_ALIASES = {
        LONGSTING: 'STING', SHORTSTING: 'STINGA',      // Zwerin (R13)
        INSTRUMENTAL: 'NOVOX',
        STINGER: 'STING', STING1: 'STING', STING2: 'STINGA',
        N0VOX: 'NOVOX',                                 // zero for O, plus a trailing space
        NODRUMSL: 'NODRUMS',                            // stray L
        BUMPERA2: 'BUMPERB',
      }
      const wantByRole = new Map()
      for (const st of song.stems) {
        const base = String(st.filename).replace(/\.[^.]+$/, '')
        const roleTok = base.slice(base.lastIndexOf('_') + 1)
        const k = _rk(roleTok) + '|' + _ext(st.filename)
        if (!wantByRole.has(k)) wantByRole.set(k, [])
        wantByRole.get(k).push({ ...st, role: roleTok })
      }
      const brokenIds = new Set(song.broken.map(st => st.mix_stem_id))
      const pairs = [], problems = [], usedIds = new Set()
      let skippedHealthy = 0, surplus = 0
      const surplusFiles = [], noRoleFiles = []
      for (const f of files) {
        const base = String(f).replace(/\.[^.]+$/, '')
        const segs = base.split('_').map(x => x.trim()).filter(Boolean)
        // Try every segment; a segment matches only if THIS SONG expects that role.
        let hit = null
        for (const seg of segs) {
          const k0 = _rk(seg)
          const k = (ROLE_ALIASES[k0] || k0) + '|' + _ext(f)
          const opts = (wantByRole.get(k) || []).filter(st => !usedIds.has(st.mix_stem_id))
          if (opts.length === 1) { hit = opts[0]; break }
          if (opts.length > 1) { problems.push(`${f}: role ${seg} (.${_ext(f)}) matches ${opts.length} stems on ${song.sku}`); hit = 'ambig'; break }
        }
        if (hit === 'ambig') continue
        if (!hit) { noRoleFiles.push(f); continue }
        usedIds.add(hit.mix_stem_id)
        if (!brokenIds.has(hit.mix_stem_id)) { skippedHealthy++; continue }
        pairs.push({ file: f, srcPath: path.join(fdir, f), size: (() => { try { return fs.statSync(path.join(fdir, f)).size } catch { return null } })(),
                     mix_stem_id: hit.mix_stem_id, targetFilename: hit.filename, b2_key: hit.b2_key, role: hit.role })
      }
      // A file with no matching role is SURPLUS, not a problem. Erik: instrument
      // stems (Bass, Strings, MANDO, BANJO, NoSaxEfx...) are a composer printing
      // like a record release rather than TV background; HAUS does not keep them.
      // The one exception: a single unlabelled file in a folder whose FULL is still
      // unclaimed is the full mix -- Zwerin sends HAUS_R13_Bosses_F#min_SOHOTENSION.wav
      // with the tag last and no role at all.
      for (const f of noRoleFiles) {
        const fullKey = 'FULL|' + _ext(f)
        const fullOpts = (wantByRole.get(fullKey) || []).filter(st => !usedIds.has(st.mix_stem_id))
        if (noRoleFiles.length === 1 && fullOpts.length === 1) {
          const st = fullOpts[0]
          usedIds.add(st.mix_stem_id)
          if (!brokenIds.has(st.mix_stem_id)) { skippedHealthy++; continue }
          pairs.push({ file: f, srcPath: path.join(fdir, f), size: (() => { try { return fs.statSync(path.join(fdir, f)).size } catch { return null } })(),
                       mix_stem_id: st.mix_stem_id, targetFilename: st.filename, b2_key: st.b2_key, role: st.role, inferred: 'unlabelled file taken as FULL' })
        } else { surplus++; surplusFiles.push(f) }
      }
      const unfilledAll = song.broken.filter(st => !usedIds.has(st.mix_stem_id))
      // Composers send wavs; the mp3 is transcoded. An unfilled .mp3 whose .wav
      // sibling of the same role WAS matched is not missing audio -- it is a file to
      // regenerate. It must not quarantine the song, but it IS reported, because the
      // PLAYER PREFERS THE MP3 and the song will not play until it exists.
      // An mp3 is transcodable whenever GOOD WAV AUDIO EXISTS for that role -- either
      // we just uploaded it, or it was already healthy in B2. The earlier version only
      // counted wavs matched in THIS run, so a song whose wav was already fine had its
      // stubbed mp3 counted as missing audio and was quarantined though complete.
      // That was 52 of the 74 ambiguous folders.
      const roleKey = fn => { const b = String(fn).replace(/\.[^.]+$/, ''); return _rk(b.slice(b.lastIndexOf('_') + 1)) }
      const goodWavRoles = new Set([
        ...pairs.filter(pr => _ext(pr.targetFilename) !== 'mp3').map(pr => roleKey(pr.targetFilename)),
        ...song.stems.filter(st => _ext(st.filename) !== 'mp3' && !brokenIds.has(st.mix_stem_id)).map(st => roleKey(st.filename))
      ])
      const mp3Derivable = unfilledAll.filter(st => _ext(st.filename) === 'mp3' && goodWavRoles.has(roleKey(st.filename)))
      const unfilled = unfilledAll.filter(st => !mp3Derivable.includes(st))
      const entry = { folder: folder.name, sku: song.sku, dbTitle: song.title, folderTitle, titleScore: best.score,
                      dbStems: song.stems.map(st => ({ f: st.filename, broken: brokenIds.has(st.mix_stem_id) })),
                      diskFiles: files,
                      files: files.length, matched: pairs.length, skippedHealthy,
                      surplus, surplusFiles,
                      unfilledStems: unfilled.length, mp3ToRegenerate: mp3Derivable.length,
                      mp3Pairs: mp3Derivable.map(st => ({ mix_stem_id: st.mix_stem_id, b2_key: st.b2_key, role: st.role })),
                      problems, pairs }
      if (problems.length || unfilled.length) { entry.reason = problems.length ? 'file/role problems' : `${unfilled.length} broken stems have no file`; ambiguous.push(entry) }
      else confident.push(entry)
    }

    let reportPath = null
    try {
      reportPath = path.join(__dirname, `corrections-match-${Date.now()}.json`)
      fs.writeFileSync(reportPath, JSON.stringify({ generated: new Date().toISOString(), root,
        counts: { brokenSkus: brokenSkus.length, folders: confident.length + ambiguous.length + unmatched.length + alreadyFine.length,
                  confident: confident.length, ambiguous: ambiguous.length, unmatched: unmatched.length,
                  alreadyFine: alreadyFine.length, filesMatched: confident.reduce((n, c) => n + c.matched, 0) },
        confident, ambiguous, unmatched, alreadyFine }, null, 2))
    } catch (e) { console.warn('[corrections] report:', e.message) }

    const counts = { brokenSkus: brokenSkus.length, folders: confident.length + ambiguous.length + unmatched.length + alreadyFine.length,
                     confident: confident.length, ambiguous: ambiguous.length, unmatched: unmatched.length,
                     alreadyFine: alreadyFine.length, filesMatched: confident.reduce((n, c) => n + c.matched, 0) }
    console.log(`[corrections] READ ONLY — ${counts.confident} confident, ${counts.ambiguous} ambiguous, ${counts.unmatched} unmatched`)
    // ── APPLY (?apply=1) ─────────────────────────────────────────────────────
    // CONFIDENT songs only. Uploads each matched file to the b2_key its row
    // ALREADY has, so there is no database write, no new SKU, and a re-run simply
    // finds the song healthy. Renames on disk only AFTER B2 confirms the byte
    // count, so a failed upload never leaves a renamed source behind.
    // ?limit=N limits the number of SONGS.
    if (req.query.apply === '1') {
      const songs = limitSongs ? confident.slice(0, limitSongs) : confident
      const done = { songs: 0, uploaded: 0, renamed: 0, failed: 0 }
      const failures = []
      for (const song of songs) {
        let songOk = true
        for (const pr of song.pairs) {
          try {
            const buf = fs.readFileSync(pr.srcPath)
            if (buf.length < STUB_LIMIT) { failures.push({ ...pr, error: `source is ${buf.length} bytes` }); done.failed++; songOk = false; continue }
            if (pr.size != null && buf.length !== pr.size) { failures.push({ ...pr, error: `source changed since scan (${buf.length} vs ${pr.size})` }); done.failed++; songOk = false; continue }

            const up = await _b2Retry({ method: 'POST', hostname: apiHost,
              urlPath: '/b2api/v3/b2_get_upload_url',
              headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
              body: { bucketId } }, 'get upload url')
            if (up.status !== 200) { failures.push({ ...pr, error: `upload url HTTP ${up.status}` }); done.failed++; songOk = false; continue }

            const host   = up.body.uploadUrl.replace(/^https?:\/\//, '').split('/')[0]
            const upPath = up.body.uploadUrl.replace(/^https?:\/\/[^/]+/, '')
            const sha1   = crypto.createHash('sha1').update(buf).digest('hex')
            const encodedName = String(pr.b2_key).split('/').map(encodeURIComponent).join('/')

            const put = await _b2Retry({ method: 'POST', hostname: host, urlPath: upPath,
              headers: { 'Authorization': up.body.authorizationToken, 'X-Bz-File-Name': encodedName,
                         'Content-Type': 'b2/x-auto', 'X-Bz-Content-Sha1': sha1, 'Content-Length': buf.length },
              body: buf, isBuffer: true }, `upload ${pr.file}`)
            const pb = Buffer.isBuffer(put.body) ? JSON.parse(put.body.toString()) : put.body
            if (put.status !== 200) { failures.push({ ...pr, error: pb?.message || `upload HTTP ${put.status}` }); done.failed++; songOk = false; continue }
            if (pb.contentLength !== buf.length) { failures.push({ ...pr, error: `B2 stored ${pb.contentLength}, expected ${buf.length}` }); done.failed++; songOk = false; continue }
            done.uploaded++

            // Only now is it safe to rename the source to the canonical name.
            try {
              const dest = path.join(path.dirname(pr.srcPath), pr.targetFilename)
              if (dest !== pr.srcPath && !fs.existsSync(dest)) { fs.renameSync(pr.srcPath, dest); done.renamed++ }
            } catch (e) { console.warn(`[corrections] rename failed for ${pr.file}: ${e.message}`) }
          } catch (e) { failures.push({ ...pr, error: e.message }); done.failed++; songOk = false }
        }
        if (songOk) done.songs++
      }
      console.log(`[corrections] APPLIED — ${done.songs} songs, ${done.uploaded} uploaded, ${done.renamed} renamed, ${done.failed} failed`)
      return res.json({ ok: true, applied: true, matcherVersion: 3, counts, done,
        remainingConfident: confident.length - songs.length, reportPath,
        failures: failures.slice(0, 20) })
    }

    if (only) return res.json({ ok: true, matcherVersion: 3, only, counts, confident, ambiguous, unmatched, alreadyFine })
    res.json({ ok: true, readOnly: true, matcherVersion: 3, counts, reportPath,
      confidentSample: confident.slice(0, 5).map(c => ({ folder: c.folder, sku: c.sku, dbTitle: c.dbTitle, matched: c.matched })),
      ambiguousSample: ambiguous.slice(0, 8).map(a => ({ folder: a.folder, sku: a.sku, reason: a.reason, problems: (a.problems || []).slice(0, 3) })),
      unmatchedSample: unmatched.slice(0, 8) })
  } catch (e) {
    console.error('[corrections] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// ─── Regenerate stubbed mp3s from the wav already in B2 ─────────────────────
// The mp3s exist because FileMaker container fields needed something small for
// taggers to audition. FileMaker is gone, but the ATMOSPHERE player still PREFERS
// the mp3 (chosen = mp3 || wav), so a stubbed mp3 silently kills a song whose wav
// is perfect. /api/b2/stream now falls back to the wav, but that streams ~40MB
// where ~5MB would do -- which Kyle feels over the tunnel.
//
// Transcodes wav -> mp3 and uploads to the mp3 row's EXISTING b2_key. No database
// write, no new rows, re-runnable: a regenerated mp3 is simply no longer broken.
// Dry run unless ?apply=1. ?limit=N. ?bitrate=320k default.
app.get('/api/b2/regen-mp3', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const apply   = req.query.apply === '1'
  const limit   = parseInt(req.query.limit || '0') || 0
  const bitrate = /^\d{2,3}k$/.test(String(req.query.bitrate || '')) ? req.query.bitrate : '320k'
  const STUB_LIMIT = 1024
  const FFMPEG = ['/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/bin/ffmpeg'].find(p => { try { return fs.existsSync(p) } catch { return false } })
  if (!FFMPEG) return res.json({ ok: false, error: 'ffmpeg not found (looked in /usr/local/bin, /opt/homebrew/bin, /usr/bin)' })
  try {
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const downloadHost = b2Auth.downloadUrl.replace(/^https?:\/\//, '')
    const br = await _b2Retry({ method: 'GET', hostname: apiHost,
      urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
      headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
    const bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    const sizeOf = new Map()
    let pages = 0, startFileName = null
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `regen page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) sizeOf.set(f.fileName, f.contentLength)
      startFileName = r.body.nextFileName; pages++
    } while (startFileName && pages < 200)

    const rows = (await _pgRetry(
      `SELECT mix_stem_id, sku_root, filename, b2_key FROM mix_stems
        WHERE b2_key IS NOT NULL AND lower(b2_key) LIKE '%.mp3'`, [], 'regen mp3 rows')).rows

    const work = [], noSource = []
    for (const r of rows) {
      const sz = sizeOf.get(r.b2_key)
      if (sz !== undefined && sz >= STUB_LIMIT) continue          // mp3 already fine
      const wavKey = String(r.b2_key).replace(/\.mp3$/i, '.wav')
      const wavSize = sizeOf.get(wavKey)
      if (wavSize === undefined || wavSize < STUB_LIMIT) { noSource.push({ sku: r.sku_root, key: r.b2_key, reason: wavSize === undefined ? 'no wav sibling in B2' : `wav sibling is ${wavSize} bytes` }); continue }
      work.push({ ...r, wavKey, wavSize, mp3Size: sz === undefined ? null : sz })
    }

    const counts = { mp3Rows: rows.length, broken: work.length + noSource.length,
                     regenerable: work.length, noSource: noSource.length, bitrate }
    if (!apply) {
      return res.json({ ok: true, dryRun: true, counts, ffmpeg: FFMPEG,
        sample: work.slice(0, 10).map(w => ({ sku: w.sku_root, mp3: w.b2_key, wavBytes: w.wavSize })),
        noSourceSample: noSource.slice(0, 10) })
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haus-mp3-'))
    const todo = limit ? work.slice(0, limit) : work
    const done = { made: 0, failed: 0 }
    const failures = []
    for (const w of todo) {
      const wavPath = path.join(tmpDir, 'in.wav'), mp3Path = path.join(tmpDir, 'out.mp3')
      try {
        const buf = await new Promise((resolve, reject) => {
          const p2 = `/file/haus-music/${w.wavKey.split('/').map(encodeURIComponent).join('/')}`
          const rq = https.request({ hostname: downloadHost, path: p2, method: 'GET',
            headers: { 'Authorization': b2Auth.authorizationToken } }, rr => {
            if (rr.statusCode !== 200) { rr.resume(); return reject(new Error(`wav download HTTP ${rr.statusCode}`)) }
            const cs = []; rr.on('data', d => cs.push(d)); rr.on('end', () => resolve(Buffer.concat(cs))); rr.on('error', reject)
          })
          rq.on('error', reject); rq.end()
        })
        if (buf.length !== w.wavSize) throw new Error(`wav download ${buf.length}, expected ${w.wavSize}`)
        fs.writeFileSync(wavPath, buf)

        await new Promise((resolve, reject) => {
          const cp = require('child_process').execFile(FFMPEG,
            ['-y', '-loglevel', 'error', '-i', wavPath, '-codec:a', 'libmp3lame', '-b:a', bitrate, mp3Path],
            { maxBuffer: 1 << 20 }, err => err ? reject(err) : resolve())
          cp.on('error', reject)
        })
        const out = fs.readFileSync(mp3Path)
        if (out.length < STUB_LIMIT) throw new Error(`ffmpeg produced ${out.length} bytes`)

        const up = await _b2Retry({ method: 'POST', hostname: apiHost,
          urlPath: '/b2api/v3/b2_get_upload_url',
          headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
          body: { bucketId } }, 'get upload url')
        if (up.status !== 200) throw new Error(`upload url HTTP ${up.status}`)
        const host = up.body.uploadUrl.replace(/^https?:\/\//, '').split('/')[0]
        const upPath = up.body.uploadUrl.replace(/^https?:\/\/[^/]+/, '')
        const put = await _b2Retry({ method: 'POST', hostname: host, urlPath: upPath,
          headers: { 'Authorization': up.body.authorizationToken,
                     'X-Bz-File-Name': String(w.b2_key).split('/').map(encodeURIComponent).join('/'),
                     'Content-Type': 'audio/mpeg',
                     'X-Bz-Content-Sha1': crypto.createHash('sha1').update(out).digest('hex'),
                     'Content-Length': out.length },
          body: out, isBuffer: true }, `upload ${w.filename}`)
        const pb = Buffer.isBuffer(put.body) ? JSON.parse(put.body.toString()) : put.body
        if (put.status !== 200) throw new Error(pb?.message || `upload HTTP ${put.status}`)
        if (pb.contentLength !== out.length) throw new Error(`B2 stored ${pb.contentLength}, expected ${out.length}`)
        done.made++
        if (done.made % 20 === 0) console.log(`[regen-mp3] ${done.made}/${todo.length}`)
      } catch (e) { done.failed++; failures.push({ sku: w.sku_root, key: w.b2_key, error: e.message }) }
      finally { for (const f of [wavPath, mp3Path]) { try { fs.unlinkSync(f) } catch {} } }
    }
    try { fs.rmdirSync(tmpDir) } catch {}
    console.log(`[regen-mp3] done — ${done.made} made, ${done.failed} failed @ ${bitrate}`)
    res.json({ ok: true, applied: true, counts, done, remaining: work.length - todo.length, failures: failures.slice(0, 20) })
  } catch (e) {
    console.error('[regen-mp3] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// ─── Hide stray bucket-root objects ─────────────────────────────────────────
// After /api/b2/relocate-strays moved the 92 objects into their proper collection
// folders, the originals still sit at the bucket root (R48/, R67/, R82/, S20/,
// S73/). This hides them: b2_hide_file writes a hide marker so they vanish from
// listings and from the app, while the bytes stay recoverable. NOT a delete --
// b2_delete_file_version is permanent and is deliberately not implemented here.
//
// The guard that matters: a candidate is SKIPPED if any mix_stems row still
// references that key. "Nothing references it" has been wrong twice this week,
// so it is checked against the database rather than assumed.
// Dry run unless ?dryRun=0.
app.get('/api/b2/hide-strays', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.query.dryRun !== '0'
  const limit  = parseInt(req.query.limit || '0') || 0
  try {
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    let bucketId = req.query.bucketId
    if (!bucketId) {
      const br = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
      bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    }
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    // Deliberately NOT querying Postgres first. The referenced-key set is consumed
    // while filtering, which happens AFTER a multi-minute bucket listing -- holding
    // a result across that is what killed the connection. List first, then ask
    // Postgres immediately before the answer is used.
    const found = []
    let pages = 0, startFileName = null
    do {
      const params = new URLSearchParams({ bucketId, maxFileCount: '10000' })
      if (startFileName) params.set('startFileName', startFileName)
      const r = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${params}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, `hide page ${pages + 1}`)
      if (r.status !== 200) return res.json({ ok: false, error: r.body?.message || `list HTTP ${r.status}` })
      for (const f of r.body.files || []) {
        const top = String(f.fileName).split('/')[0] + '/'
        if (COLLECTION_PREFIXES.includes(top)) continue          // in a real collection
        if (!String(f.fileName).includes('/')) continue           // loose file at the root, leave it
        found.push({ key: f.fileName, size: f.contentLength })
      }
      startFileName = r.body.nextFileName
      pages++
    } while (startFileName && pages < 200)

    // Now — and only now — check what the catalogue still points at.
    const referenced = new Set((await _pgRetry(
      `SELECT DISTINCT b2_key FROM mix_stems WHERE b2_key IS NOT NULL`, [], 'hide-strays referenced keys'
    )).rows.map(r => r.b2_key))
    const candidates = [], stillReferenced = []
    for (const f of found) {
      if (referenced.has(f.key)) stillReferenced.push(f.key)
      else candidates.push(f)
    }

    const byRoot = {}
    let bytes = 0
    for (const c of candidates) {
      const root = c.key.split('/')[0]
      byRoot[root] = (byRoot[root] || 0) + 1
      bytes += c.size || 0
    }
    const counts = { candidates: candidates.length, stillReferenced: stillReferenced.length,
                     byRoot, bytesHidden: bytes }

    let reportPath = null
    try {
      reportPath = path.join(__dirname, `b2-hide-${Date.now()}.json`)
      fs.writeFileSync(reportPath, JSON.stringify({ generated: new Date().toISOString(),
        counts, candidates, stillReferenced }, null, 2))
    } catch (e) { console.warn('[b2-hide] could not write report:', e.message) }

    if (dryRun) {
      console.log(`[b2-hide] DRY RUN — ${candidates.length} to hide, ${stillReferenced.length} skipped (still referenced)`)
      return res.json({ ok: true, dryRun: true, counts, reportPath,
        sample: candidates.slice(0, 20).map(c => c.key), stillReferenced: stillReferenced.slice(0, 20) })
    }

    // Refuse to run blind: if anything is still referenced, stop and report it.
    if (stillReferenced.length) {
      return res.json({ ok: false, error: `${stillReferenced.length} candidate keys are still referenced by mix_stems — refusing to hide anything`,
                        stillReferenced: stillReferenced.slice(0, 20), reportPath })
    }

    const todo = limit ? candidates.slice(0, limit) : candidates
    let hidden = 0
    const failures = []
    for (const c of todo) {
      try {
        const r = await _b2Retry({ method: 'POST', hostname: apiHost,
          urlPath: '/b2api/v3/b2_hide_file',
          headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
          body: { bucketId, fileName: c.key } }, c.key)
        if (r.status !== 200) { failures.push({ ...c, error: r.body?.message || `HTTP ${r.status}` }); continue }
        hidden++
      } catch (e) { failures.push({ ...c, error: e.message }) }
    }
    console.log(`[b2-hide] done — ${hidden} hidden, ${failures.length} failed. Bytes are recoverable; nothing was deleted.`)
    res.json({ ok: true, dryRun: false, attempted: todo.length, hidden, failed: failures.length,
               remaining: candidates.length - todo.length, reportPath, failures: failures.slice(0, 30) })
  } catch (e) {
    console.error('[b2-hide] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// ─── Hide specific B2 keys ──────────────────────────────────────────────────
// POST /api/b2/hide-keys   body: { keys: ["nimbus/...", ...], dryRun: false }
//
// /api/b2/hide-strays only touches loose objects OUTSIDE the collection folders, so it
// can never hide a redundant copy that sits inside one (e.g. a second composer-folder
// spelling under nimbus/). This hides exactly the keys it is handed, nothing else.
// b2_hide_file only -- bytes stay recoverable; b2_delete_file_version is deliberately
// not implemented here (standing rule).
//
// Guards: DRY RUN unless the body says dryRun:false explicitly. Every key must be a full
// object key under a collection folder. A key that any mix_stems row still points at is
// never hidden -- if ANY requested key is referenced the whole live run is refused,
// same posture as hide-strays. A key not currently visible in B2 (already hidden, or
// never existed) is reported as notFound and skipped.
app.post('/api/b2/hide-keys', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.body?.dryRun !== false
  const raw = req.body?.keys
  if (!Array.isArray(raw) || !raw.length) return res.json({ ok: false, error: 'body needs keys: ["nimbus/...", ...]' })
  const keys = [...new Set(raw.map(k => String(k)))]
  if (keys.length > 200) return res.json({ ok: false, error: `${keys.length} keys is over the 200 limit -- split the list` })
  const bad = keys.filter(k => !k.includes('/') || k.startsWith('/') || k.endsWith('/') ||
                               !COLLECTION_PREFIXES.includes(k.split('/')[0] + '/'))
  if (bad.length) return res.json({ ok: false, error: 'every key must be a full object key under a collection folder', bad: bad.slice(0, 10) })
  try {
    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const br = await _b2Retry({ method: 'GET', hostname: apiHost,
      urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
      headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
    const bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    // Confirm each key is a live object right now, and capture size + upload time so the
    // caller can see WHEN each copy was written before agreeing to hide it.
    const found = [], notFound = []
    for (const key of keys) {
      const pr = new URLSearchParams({ bucketId, prefix: key, maxFileCount: '5' })
      const lr = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${pr}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'hide-keys lookup')
      if (lr.status !== 200) return res.json({ ok: false, error: lr.body?.message || `list HTTP ${lr.status}` })
      const hit = (lr.body.files || []).find(f => f.fileName === key)
      if (hit) found.push({ key, size: hit.contentLength, uploaded: new Date(hit.uploadTimestamp).toISOString() })
      else notFound.push(key)
    }

    // Ask Postgres only now, right before the answer is used.
    const referenced = (await _pgRetry(
      `SELECT DISTINCT b2_key FROM mix_stems WHERE b2_key = ANY($1::text[])`, [keys], 'hide-keys referenced'
    )).rows.map(r => r.b2_key)
    const refSet = new Set(referenced)
    const candidates = found.filter(f => !refSet.has(f.key))
    const counts = { requested: keys.length, liveInB2: found.length, notFound: notFound.length,
                     stillReferenced: referenced.length, wouldHide: candidates.length }

    if (dryRun) {
      console.log(`[b2-hide-keys] DRY RUN — ${candidates.length} to hide, ${referenced.length} referenced, ${notFound.length} not found`)
      return res.json({ ok: true, dryRun: true, counts, candidates, notFound, stillReferenced: referenced })
    }
    if (referenced.length) {
      return res.json({ ok: false, error: `${referenced.length} requested keys are still referenced by mix_stems — refusing to hide anything`,
                        stillReferenced: referenced.slice(0, 20), counts })
    }
    let hidden = 0
    const failures = []
    for (const c of candidates) {
      try {
        const r = await _b2Retry({ method: 'POST', hostname: apiHost,
          urlPath: '/b2api/v3/b2_hide_file',
          headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
          body: { bucketId, fileName: c.key } }, c.key)
        if (r.status !== 200) { failures.push({ key: c.key, error: r.body?.message || `HTTP ${r.status}` }); continue }
        hidden++
      } catch (e) { failures.push({ key: c.key, error: e.message }) }
    }
    console.log(`[b2-hide-keys] done — ${hidden} hidden, ${failures.length} failed. Bytes are recoverable; nothing was deleted.`)
    res.json({ ok: true, dryRun: false, counts, attempted: candidates.length, hidden, failed: failures.length, failures, notFound })
  } catch (e) {
    console.error('[b2-hide-keys] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// ─── Re-key a SKU's B2 objects (server-side copy) ────────────────────────────
// POST /api/b2/rekey-sku   body: { map: { "<oldSku>": "<newSku>", ... }, dryRun: false }
//
// For SKUs that must be renumbered (e.g. the 2026-09-25 R13a counter incident left
// 10-character R13a15905x..R13a15942x SKUs). The new key is DERIVED from each
// mix_stems.b2_key already on record: the one path segment that starts "<oldSku>_" gets
// "<newSku>_" instead; every other segment (collection, composer folder, filename) is
// untouched. Nothing is constructed.
//
// b2_copy_file only. The ORIGINAL objects are left in place and mix_stems is NOT touched
// here -- the DB rename (SQL, one guarded transaction) and hide-keys on the old keys are
// separate steps. DRY RUN unless the body says dryRun:false.
//
// Refuses (nothing copied) if: a map entry is malformed or collides; an old SKU is not
// in titles; a new SKU already exists in titles; any derived key is already referenced
// by a mix_stems row; an old key is not a live B2 object; a destination key already
// exists in B2 with a different size; a key's folder segment does not match; or more than
// 200 keys would be copied (split the map).
app.post('/api/b2/rekey-sku', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  if (!pgPool)  return res.json({ ok: false, error: 'DB not connected' })
  const dryRun = req.body?.dryRun !== false
  const map = req.body?.map
  if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.keys(map).length) {
    return res.json({ ok: false, error: 'body needs map: { "<oldSku>": "<newSku>", ... }' })
  }
  const skuRe = /^[A-Z][0-9]{2}[a-z][0-9]{4,6}$/
  const olds = Object.keys(map), news = olds.map(o => String(map[o]))
  const badEntries = olds.filter((o, i) => !skuRe.test(o) || !skuRe.test(news[i]) || o === news[i])
  if (badEntries.length) return res.json({ ok: false, error: 'malformed or identical SKU in map', bad: badEntries.slice(0, 10) })
  if (new Set(news).size !== news.length) return res.json({ ok: false, error: 'two old SKUs map to the same new SKU' })
  if (news.some(n => olds.includes(n))) return res.json({ ok: false, error: 'a new SKU is also an old SKU in this map -- split into separate runs' })
  try {
    const problems = []
    const inTitles = (await _pgRetry(`SELECT sku_root FROM titles WHERE sku_root = ANY($1::text[])`, [olds], 'rekey old titles')).rows.map(r => r.sku_root)
    olds.filter(o => !inTitles.includes(o)).forEach(o => problems.push({ sku: o, problem: 'old SKU not in titles' }))
    const newExist = (await _pgRetry(`SELECT sku_root FROM titles WHERE sku_root = ANY($1::text[])`, [news], 'rekey new titles')).rows.map(r => r.sku_root)
    newExist.forEach(n => problems.push({ sku: n, problem: 'new SKU already exists in titles' }))

    const stems = (await _pgRetry(
      `SELECT mix_stem_id, sku_root, filename, b2_key FROM mix_stems WHERE sku_root = ANY($1::text[]) AND b2_key IS NOT NULL ORDER BY sku_root, b2_key`,
      [olds], 'rekey stems')).rows
    const pairs = []
    for (const r of stems) {
      const segs = r.b2_key.split('/')
      const hit = segs.map((sg, i) => sg.startsWith(r.sku_root + '_') ? i : -1).filter(i => i >= 0)
      if (hit.length !== 1 || !COLLECTION_PREFIXES.includes(segs[0] + '/')) {
        problems.push({ key: r.b2_key, problem: 'cannot derive new key (folder segment for the old SKU not found exactly once)' }); continue
      }
      const ns = map[r.sku_root]
      const out = segs.slice(); out[hit[0]] = ns + segs[hit[0]].slice(r.sku_root.length)
      pairs.push({ sku: r.sku_root, newSku: ns, from: r.b2_key, to: out.join('/') })
    }
    const noStems = olds.filter(o => !stems.some(r => r.sku_root === o))
    noStems.forEach(o => problems.push({ sku: o, problem: 'no mix_stems rows with a b2_key' }))
    if (pairs.length > 200) return res.json({ ok: false, error: `${pairs.length} keys is over the 200 limit -- split the map`, skus: olds.length })

    const toKeys = pairs.map(p => p.to)
    const refTo = (await _pgRetry(`SELECT DISTINCT b2_key FROM mix_stems WHERE b2_key = ANY($1::text[])`, [toKeys], 'rekey dest referenced')).rows.map(r => r.b2_key)
    refTo.forEach(k => problems.push({ key: k, problem: 'destination key is already referenced by mix_stems' }))

    const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
    const br = await _b2Retry({ method: 'GET', hostname: apiHost,
      urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
      headers: { 'Authorization': b2Auth.authorizationToken } }, 'list buckets')
    const bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
    if (!bucketId) return res.json({ ok: false, error: 'bucket haus-music not found' })

    const lookup = async (key) => {
      const pr = new URLSearchParams({ bucketId, prefix: key, maxFileCount: '5' })
      const lr = await _b2Retry({ method: 'GET', hostname: apiHost,
        urlPath: `/b2api/v3/b2_list_file_names?${pr}`,
        headers: { 'Authorization': b2Auth.authorizationToken } }, 'rekey lookup')
      if (lr.status !== 200) throw new Error(lr.body?.message || `list HTTP ${lr.status}`)
      return (lr.body.files || []).find(f => f.fileName === key) || null
    }
    let toCopy = 0, alreadyThere = 0
    for (const p of pairs) {
      const src = await lookup(p.from)
      if (!src) { problems.push({ key: p.from, problem: 'old key is not a live B2 object' }); continue }
      p.size = src.contentLength; p.fromId = src.fileId
      const dst = await lookup(p.to)
      if (!dst) { p.status = 'toCopy'; toCopy++ }
      else if (dst.contentLength === src.contentLength) { p.status = 'alreadyThere'; alreadyThere++ }
      else problems.push({ key: p.to, problem: `destination exists with different size (${dst.contentLength} vs ${src.contentLength})` })
    }
    const counts = { skus: olds.length, keys: pairs.length, toCopy, alreadyThere, problems: problems.length }

    if (dryRun || problems.length) {
      const reportPath = path.join(__dirname, `b2-rekey-${dryRun ? 'dry' : 'refused'}-${Date.now()}.json`)
      try { fs.writeFileSync(reportPath, JSON.stringify({ generated: new Date().toISOString(), counts, problems, pairs }, null, 2)) } catch (e) {}
      console.log(`[b2-rekey] ${dryRun ? 'DRY RUN' : 'REFUSED'} -- ${toCopy} to copy, ${alreadyThere} already there, ${problems.length} problems`)
      if (!dryRun) return res.json({ ok: false, error: 'problems found -- nothing copied', counts, problems: problems.slice(0, 30), reportPath })
      return res.json({ ok: true, dryRun: true, counts, problems: problems.slice(0, 30), reportPath, sample: pairs.slice(0, 6).map(({ fromId, ...r }) => r) })
    }

    let copied = 0
    const failures = []
    for (const p of pairs.filter(x => x.status === 'toCopy')) {
      try {
        const r = await _b2Retry({ method: 'POST', hostname: apiHost,
          urlPath: '/b2api/v3/b2_copy_file',
          headers: { 'Authorization': b2Auth.authorizationToken, 'Content-Type': 'application/json' },
          body: { sourceFileId: p.fromId, fileName: p.to, destinationBucketId: bucketId } }, p.to)
        if (r.status !== 200) { failures.push({ ...p, error: r.body?.message || `HTTP ${r.status}` }); continue }
        if (r.body.contentLength !== p.size) { failures.push({ ...p, error: `copy landed ${r.body.contentLength}, expected ${p.size}` }); continue }
        copied++
      } catch (e) { failures.push({ ...p, error: e.message }) }
    }
    const reportPath = path.join(__dirname, `b2-rekey-live-${Date.now()}.json`)
    try { fs.writeFileSync(reportPath, JSON.stringify({ generated: new Date().toISOString(), counts, copied, failures,
      pairs: pairs.map(({ fromId, ...r }) => r) }, null, 2)) } catch (e) {}
    console.log(`[b2-rekey] done -- ${copied} copied within B2, ${failures.length} failed. Originals untouched; mix_stems untouched.`)
    res.json({ ok: true, dryRun: false, counts, copied, alreadyThere, failed: failures.length, failures: failures.slice(0, 30), reportPath })
  } catch (e) {
    console.error('[b2-rekey] error:', e.message)
    res.json({ ok: false, error: e.message })
  }
})

app.post('/api/b2/download-file', async (req, res) => {
  if (!b2Auth) return res.json({ ok: false, error: 'B2 not authorized' })
  const { url, destPath } = req.body
  try {
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true })
    const parsedUrl = new URL(url)
    const result    = await _b2Request({
      method: 'GET', hostname: parsedUrl.hostname,
      urlPath: parsedUrl.pathname + parsedUrl.search,
      headers: { 'Authorization': b2Auth.authorizationToken },
      isBuffer: true
    })
    if (result.status !== 200) return res.json({ ok: false, error: `HTTP ${result.status}` })
    fs.writeFileSync(destPath, result.body)
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ─── B2 Rebuild Stem Keys (server-side) ───────────────────────────────────
app.post('/api/b2/rebuild-stem-keys', async (req, res) => {
  if (!b2Auth) return res.status(503).json({ error: 'B2 not authorized' })

  let client = null
  try {
    // Create pooled connection for rebuild (pooler is better for concurrent connections)
    const cfgPath = path.join(os.homedir(), '.haus-workspace-cfg.json')
    let connStr = process.env.DATABASE_URL
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
      if (cfg.pgConn) connStr = cfg.pgConn
    }
    if (!connStr) throw new Error('No database connection string found')

    const { Client } = require('pg')
    console.log('[b2-rebuild] Using connection string:', connStr.slice(0, 50) + '...')
    client = new Client({ connectionString: connStr, ssl: { rejectUnauthorized: false } })
    await client.connect()
    console.log('[b2-rebuild] Connected via pooled client')

    const BATCH_SIZE = 100
    let scanned = 0, updated = 0, errors = 0
    let startFileName = null

    console.log('[b2-rebuild] Starting scan of haus-music bucket…')
    res.setHeader('Content-Type', 'application/json')
    res.write('{"status":"Scanning B2 for audio files…","progress":0}\n')

    // Paginate through all files in bucket
    while (true) {
      const apiHost = b2Auth.apiUrl.replace(/^https?:\/\//, '')
      // Get bucket ID from request or use hardcoded (should match your bucket)
      const bucketId = req.body.bucketId || '707a97f6e032b16c9be50d1a'
      const urlPath = `/b2api/v3/b2_list_file_names?bucketId=${encodeURIComponent(bucketId)}&maxFileCount=10000${startFileName ? `&startFileName=${encodeURIComponent(startFileName)}` : ''}`

      const result = await _b2Request({
        method: 'GET',
        hostname: apiHost,
        urlPath,
        headers: { 'Authorization': b2Auth.authorizationToken }
      })

      if (result.status !== 200) {
        console.error('[b2-rebuild] B2 list error:', result.status, result.body)
        // .release() is a POOLED-client method; this is a plain pg.Client, which has
        // .end(). Calling release() here threw a second error while handling the first.
        if (client) { try { await client.end() } catch {} }
        return res.json({ ok: false, error: `B2 API error: ${result.status}` })
      }

      const files = result.body.files || []
      if (!files.length) break

      // Process files in batches
      const batch = []
      for (const f of files) {
        if (!/\.(wav|mp3|aif|aiff)$/i.test(f.fileName)) continue
        const fileName = f.fileName.split('/').pop()
        // WAS: if (!/^HAUS_/i.test(fileName)) continue
        // That one line is why 1,481 specialty cues never got stem rows. Files named
        // SKU-first (C27a0152_SIB_CoalTrain_E_FULL.wav) are just as valid as HAUS_*
        // ones -- the specialty families predate the HAUS_ convention. Accept either.
        // Measured 2026-09-09: 1,421 audio objects in the bucket are not HAUS_-named.
        if (!/^HAUS_/i.test(fileName) && !/^[A-Z][0-9]{2}[a-z][0-9A-Za-z]{3,5}_/.test(fileName)) continue

        scanned++
        batch.push({ b2Key: f.fileName, fileName })

        if (batch.length >= BATCH_SIZE) {
          const updateCount = await updateMixStemsBatch(client, batch)
          updated += updateCount
          batch.length = 0
          res.write(`{"status":"Processed ${scanned} files, updated ${updated}…","progress":${Math.min(100, Math.round(scanned / 100))}}\n`)
        }
      }

      // Process remaining batch
      if (batch.length) {
        const updateCount = await updateMixStemsBatch(client, batch)
        updated += updateCount
      }

      // Check for next page
      startFileName = result.body.nextFileName
      if (!startFileName) break
    }

    console.log(`[b2-rebuild] Complete: scanned ${scanned}, updated ${updated}`)
    res.write(`{"ok":true,"scanned":${scanned},"updated":${updated},"errors":${errors}}\n`)
    res.end()
  } catch (e) {
    console.error('[b2-rebuild] error:', e.message)
    res.json({ ok: false, error: e.message })
  } finally {
    if (client) {
      try {
        await client.end()
      } catch (e) {
        console.error('[b2-rebuild] client close error:', e.message)
      }
    }
  }
})

async function updateMixStemsBatch(pool, batch, retries = 3) {
  if (!batch.length) return 0

  let updated = 0
  // Update one file at a time to avoid overwhelming Neon pool
  for (const item of batch) {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const result = await pool.query(
          `UPDATE mix_stems SET b2_key = $1 WHERE filename = $2 AND b2_key IS NULL RETURNING mix_stem_id`,
          [item.b2Key, item.fileName]
        )
        if (result.rowCount) updated++
        break  // Success, move to next file
      } catch (e) {
        if (attempt < retries) {
          const delay = 500 * attempt
          await new Promise(resolve => setTimeout(resolve, delay))
        } else {
          // After retries fail, skip this file and continue
          console.error(`[b2-rebuild] failed to update ${item.fileName}: ${e.message}`)
        }
      }
    }
  }
  return updated
}

// ─── Intake API ────────────────────────────────────────────────────────────

// Current album digit: 4 = Nimbus (bump to 5 when Nimbus reaches 10,000 titles)
const CURRENT_ALBUM_DIGIT = 4

// generateSku — atomic: reads + increments sku_sequences in one transaction.
// Also keeps teams.next_seq in sync.
// Padding rules:
//   seq < 1000  → 3-digit pad  (e.g. R25a0014 = seq 1 + album 4)
//   seq ≥ 1000  → 4-digit pad  (e.g. R13a10513 = seq 1051 + album 3)
async function generateSku(composerFullId, albumDigit = CURRENT_ALBUM_DIGIT) {
  if (!pgPool) throw new Error('Database not connected')
  const client = await pgPool.connect()
  try {
    await client.query('BEGIN')

    const result = await client.query(`
      UPDATE sku_sequences
      SET next_seq = next_seq + 1
      WHERE composer_full_id = $1
      RETURNING next_seq - 1 AS seq
    `, [composerFullId])

    if (result.rows.length === 0) {
      await client.query('ROLLBACK')
      throw new Error(`Unknown team: ${composerFullId}`)
    }

    const seq = parseInt(result.rows[0].seq)

    // ── Sanity guard ────────────────────────────────────────────────────
    // 2026-09-25: sku_sequences.next_seq for R13a was found corrupted to
    // ~15,905 (real usage was ~1,591), silently producing malformed SKUs
    // for 14 titles before anyone noticed. Refuse to issue a SKU that
    // jumps unreasonably far past the highest sequence actually already
    // used for this composer -- almost certainly a corrupted counter.
    const SEQ_JUMP_GUARD = 500
    const maxRow = await client.query(`
      SELECT MAX(CAST(substring(left(sku_root, -1) FROM '(\d+)$') AS INTEGER)) AS max_seq
      FROM titles
      WHERE composer_id = $1
        AND sku_root ~ '^[A-Z0-9]+[a-z]\d{4,5}$'
    `, [composerFullId])
    const maxIssued = maxRow.rows[0]?.max_seq != null ? parseInt(maxRow.rows[0].max_seq, 10) : null
    if (maxIssued !== null && seq > maxIssued + SEQ_JUMP_GUARD) {
      await client.query('ROLLBACK')
      throw new Error(`[generateSku] REFUSING to issue ${composerFullId}${seq} -- jumps ${seq - maxIssued} past the highest real sequence already used (${maxIssued}). sku_sequences.next_seq for "${composerFullId}" is likely corrupted -- check it manually (see 2026-09-25 R13a incident) before retrying.`)
    }

    const padded = seq < 1000
      ? String(seq).padStart(3, '0')
      : String(seq).padStart(4, '0')
    const skuRoot = `${composerFullId}${padded}${albumDigit}`

    // Keep teams.next_seq in sync (best-effort — won't fail the transaction)
    await client.query(`
      UPDATE teams SET next_seq = next_seq + 1
      WHERE composer_full_id = $1
    `, [composerFullId])

    await client.query('COMMIT')
    return { skuRoot, seq }
  } catch (e) {
    try { await client.query('ROLLBACK') } catch {}
    throw e
  } finally {
    client.release()
  }
}

// GET /api/intake/teams — list all active teams for the team picker
app.get('/api/intake/teams', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    const result = await _pgRetry(`
      SELECT t.team_id, t.composer_full_id, t.composer_prefix,
             t.has_cowriters, t.is_jup, t.status,
             s.next_seq
      FROM   teams t
      LEFT JOIN sku_sequences s ON s.composer_full_id = t.composer_full_id
      WHERE  t.status = 'active'
        AND  t.composer_full_id IS NOT NULL
        AND  t.composer_full_id != ''
      ORDER BY t.composer_full_id
    `)
    res.json({ ok: true, teams: result.rows })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// POST /api/intake/generate-sku — atomically reserve the next SKU for a team
// Body: { composerFullId, albumDigit? }
// Returns: { ok, skuRoot, seq }
app.post('/api/intake/generate-sku', async (req, res) => {
  const { composerFullId, albumDigit } = req.body
  if (!composerFullId) return res.json({ ok: false, error: 'composerFullId required' })
  try {
    const { skuRoot, seq } = await generateSku(
      composerFullId,
      albumDigit ?? CURRENT_ALBUM_DIGIT
    )
    res.json({ ok: true, skuRoot, seq })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// POST /api/intake/save-title — write a completed intake to the titles table
// Body: {
//   skuRoot, composerFullId, teamId?,
//   title, key?, bpm?, description?,
//   mood1Id?, mood2Id?, kslId?,
//   primaryGenreId?, secondaryGenreId?,
//   isJup?
// }
// Returns: { ok, skuRoot }
app.post('/api/intake/save-title', async (req, res) => {
  const {
    skuRoot, composerFullId, teamId,
    title, key, bpm, description,
    mood1Id, mood2Id, kslId,
    primaryGenreId, secondaryGenreId,
    isJup
  } = req.body

  if (!skuRoot)        return res.json({ ok: false, error: 'skuRoot required' })
  if (!title)          return res.json({ ok: false, error: 'title required' })
  if (!composerFullId) return res.json({ ok: false, error: 'composerFullId required' })

  if (!pgPool) return res.json({ ok: false, error: 'Database not connected' })
  try {
    // Guard: refuse to overwrite an existing title
    const existing = await _pgRetry(
      `SELECT 1 FROM titles WHERE sku_root = $1`, [skuRoot]
    )
    if (existing.rows.length > 0) {
      return res.json({ ok: false, error: `SKU ${skuRoot} already exists in titles` })
    }

    await _pgRetry(`
      INSERT INTO titles (
        sku_root, composer_id, team_id,
        title, key, bpm, description,
        mood_1_id, mood_2_id, ksl_id,
        primary_genre_id, secondary_genre_id,
        is_jup, created_at, updated_at
      ) VALUES (
        $1,  $2,  $3,
        $4,  $5,  $6,  $7,
        $8,  $9,  $10,
        $11, $12,
        $13, now(), now()
      )
    `, [
      skuRoot,              composerFullId,        teamId        || null,
      title,                key           || null, bpm           || null, description || null,
      mood1Id       || null, mood2Id      || null, kslId         || null,
      primaryGenreId || null, secondaryGenreId || null,
      isJup ?? false
    ])

    res.json({ ok: true, skuRoot })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// ─── Staged-file watcher ──────────────────────────────────────────────────
// Watches for composer DROP FOLDERS in staging (e.g. R13a_SongTitle_Cm/)
// and caches their metadata so Intake loads instantly from DB.

const IS_DROP_FOLDER = /^[A-Z]\d{2}[a-zA-Z]/i
const AUDIO_EXT      = /\.(wav|mp3|aiff?|flac|m4a)$/i

// Musical key regex — matches Ab, Bbm, C#, Dmaj, etc. (same as client-side KEY_RE)
// Accepts C, Cm, Csharp, Cb and the spelled forms Cmaj / Eminor / Fmin, which the
// previous pattern missed — those segments fell through and polluted the title.
const KEY_RE_SERVER = /^([A-Ga-g](?:sharp|flat|##?|bb?)?(?:m|min|minor|maj|major)?)$/i

// Known genre/collection tags, loaded from the folder_tags table. Folder names put
// tags on either side of the key (R48a_AGAVE FEVER_TEX_DESERT_D as well as
// R48a_TITLE_D_HEARTLAND), so position alone cannot separate tag from title.
let FOLDER_TAGS = new Set()
async function loadFolderTags() {
  if (!pgPool) return
  try {
    const r = await _pgRetry('SELECT tag FROM folder_tags')
    FOLDER_TAGS = new Set(r.rows.map(x => String(x.tag).trim().toUpperCase()))
    console.log(`[tags] loaded ${FOLDER_TAGS.size} folder tags`)
  } catch (e) {
    console.warn('[tags] could not load folder_tags:', e.message)
  }
}

function parseFolderDrop(folderName) {
  // Folder name format: {ComposerID}_{TitleWords}_{Key}[_tag...]
  // e.g. R13a_TensionRise_Cm  or  R63p_SkyWalker_Gmaj_COUNTRY
  // Search backwards for the musical key so trailing genre tags (COUNTRY, COMEDY, etc.)
  // don't get absorbed into the title or mistaken for the key.
  const parts      = folderName.split('_')
  const composerID = parts[0]
  const rest       = parts.slice(1)           // everything after composerID

  // Classify every segment independently instead of by position. Taking
  // rest.slice(0, keyIdx) as the title absorbed any tag that appeared BEFORE the
  // key, e.g. R48a_AMERICAN MADE_HEARTLAND_Bb -> "AMERICAN MADE HEARTLAND".
  // A segment is the key if it matches KEY_RE_SERVER, a tag if it is in
  // folder_tags, otherwise part of the title. Unknown segments fall through to
  // the title deliberately: a visible extra word is recoverable, a silently
  // truncated title is not.
  let key = null
  const titleParts = [], tagParts = []
  for (const raw of rest) {
    const seg = String(raw).trim()
    if (!seg) continue
    if (!key && KEY_RE_SERVER.test(seg)) { key = seg; continue }
    if (FOLDER_TAGS.has(seg.toUpperCase())) { tagParts.push(seg); continue }
    titleParts.push(seg)
  }

  return {
    composer_id: composerID,
    title:       titleParts.join(' '),
    key:         key || null,
  }
}

async function processDrop(_pool, mm, dropPath, lotFolder) {
  const pool = pgPool  // always use current global pool, not the captured startup reference
  const folderName = path.basename(dropPath)
  if (!IS_DROP_FOLDER.test(folderName)) return

  // Wait a moment for all files to finish syncing
  await new Promise(r => setTimeout(r, 3000))
  if (!fs.existsSync(dropPath)) return

  let allFiles
  try { allFiles = fs.readdirSync(dropPath) } catch { return }
  const audioFiles = allFiles.filter(f => AUDIO_EXT.test(f))
  if (!audioFiles.length) return

  const parsed = parseFolderDrop(folderName)

  // Use the FULL file for tag scraping; fall back to first audio file
  const fullFile = audioFiles.find(f => /_FULL\./i.test(f)) || audioFiles[0]
  const fullPath = path.join(dropPath, fullFile)

  let bpm = null, key = parsed.key, duration_sec = null, album = null
  if (mm) {
    try {
      const meta = await mm.parseFile(fullPath, { duration: true, skipCovers: true })
      const c = meta.common
      bpm          = c.bpm || null
      key          = c.key || parsed.key
      duration_sec = meta.format.duration || null
      album        = c.album || null
    } catch {}
  }

  try {
    await pool.query(`
      INSERT INTO staged_files
        (filename, filepath, title, composer_id, version, key, bpm, duration_sec, album, raw_tags)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (filepath) DO UPDATE SET
        title        = EXCLUDED.title,
        key          = EXCLUDED.key,
        bpm          = EXCLUDED.bpm,
        duration_sec = EXCLUDED.duration_sec,
        album        = EXCLUDED.album,
        raw_tags     = EXCLUDED.raw_tags,
        status       = 'pending'
    `, [
      folderName, dropPath,
      parsed.title, parsed.composer_id, null,
      key, bpm, duration_sec, album,
      JSON.stringify({ audioFiles, lotFolder: lotFolder || null })
    ])
    console.log(`🎵 Staged drop: ${folderName} (${audioFiles.length} files)`)
  } catch (e) {
    console.warn(`⚠ Failed to stage drop ${folderName}:`, e.message)
  }
}

let _watcher = null

async function startStagingWatcher(pool) {
  const cfgPath = path.join(os.homedir(), '.haus-workspace-cfg.json')
  let stagingDir = null
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    stagingDir = cfg.staging
  } catch {}
  if (!stagingDir || !fs.existsSync(stagingDir)) {
    console.log('⚠ Staging watcher: no staging folder configured, skipping')
    return
  }

  let mm = null
  try { mm = require('music-metadata') } catch {
    console.log('⚠ Staging watcher: music-metadata not installed — run: npm install music-metadata@7 chokidar@3')
  }
  let chokidar
  try { chokidar = require('chokidar') } catch {
    console.log('⚠ Staging watcher: chokidar not installed — run: npm install chokidar@3')
    return
  }

  if (_watcher) { try { _watcher.close() } catch {} }

  // Watch depth:2 to catch drops inside lot subfolders too
  _watcher = chokidar.watch(stagingDir, {
    persistent:      true,
    ignoreInitial:   true,   // don't re-process existing folders on startup
    depth:           2,
    ignored:         /(^|[\/\\])(\.|Icon\r|\.dropbox|_deleted)/,
    awaitWriteFinish: { stabilityThreshold: 3000, pollInterval: 500 },
  })

  _watcher.on('addDir', async dirPath => {
    if (dirPath === stagingDir) return
    const folderName = path.basename(dirPath)
    if (!IS_DROP_FOLDER.test(folderName)) return
    // Determine if inside a lot subfolder
    const parent = path.dirname(dirPath)
    const lotFolder = parent !== stagingDir ? path.basename(parent) : null
    // Read the live pool, never the one captured when the watcher started.
    // reconnectPg() swaps pgPool and ends the old one 5s later, so a captured
    // reference goes dead on the first reconnect and every drop after that
    // fails with "Cannot use a pool after calling end on the pool" -- silently,
    // in the addDir case, which meant new drops stopped being staged at all.
    if (!pgPool) { console.warn('[staging] no pg pool, skipping drop:', folderName); return }
    await processDrop(pgPool, mm, dirPath, lotFolder)
  })

  // Removal is the other half. Without this the table only ever grows and the
  // intake sidebar accumulates every folder that has ever passed through.
  _watcher.on('unlinkDir', async dirPath => {
    if (dirPath === stagingDir) return
    if (!IS_DROP_FOLDER.test(path.basename(dirPath))) return
    if (!pgPool) return
    try {
      const r = await _pgRetry(
        `UPDATE staged_files SET status='gone' WHERE filepath=$1 AND status='pending'`, [dirPath])
      if (r.rowCount) console.log(`[staging] ${path.basename(dirPath)} left staging - row retired`)
    } catch (e) { console.warn('[staging] unlinkDir update failed:', e.message) }
  })

  console.log(`👁 Staging watcher started: ${stagingDir}`)
}

// ─── Staged-files API ──────────────────────────────────────────────────────
app.get('/api/staged-files', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const r = await _pgRetry(
      `SELECT * FROM staged_files WHERE status IN ('pending','processing') ORDER BY arrived_at ASC`
    )
    // Reconcile against disk. The watcher is add-only (chokidar addDir), so a
    // folder that left staging -- archived after intake, or moved by hand --
    // leaves its row 'pending' forever and the intake sidebar keeps showing it.
    // Anything whose filepath no longer exists is a ghost: retire it here so
    // the list is always what is actually sitting in staging right now.
    const live = [], ghosts = []
    for (const row of r.rows) {
      let exists = false
      try { exists = !!row.filepath && fs.existsSync(row.filepath) } catch { exists = false }
      if (exists) live.push(row); else ghosts.push(row.id)
    }
    if (ghosts.length) {
      try {
        await _pgRetry(
          `UPDATE staged_files SET status='gone' WHERE id = ANY($1::int[])`, [ghosts])
        console.log(`[staging] retired ${ghosts.length} stale staged_files row(s) (folder no longer on disk)`)
      } catch (e) { console.warn('[staging] could not retire stale rows:', e.message) }
    }
    res.json({ ok: true, files: live, retired: ghosts.length })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.delete('/api/staged-files/:id', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    // Soft delete: mark imported rather than removing the row, so staging history
    // survives and a failed cleanup is diagnosable. The listing endpoint filters
    // status='pending', so the effect for the UI is identical.
    const r = await _pgRetry(
      `UPDATE staged_files SET status='imported' WHERE id=$1`, [req.params.id])
    res.json({ ok: true, updated: r.rowCount })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Delete by filepath — fallback for drops that came from live disk scan (no id)
app.delete('/api/staged-files/by-path', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  const { path: filePath } = req.query
  if (!filePath) return res.json({ ok: false, error: 'path required' })
  try {
    // Soft delete — see the :id handler above.
    const r = await _pgRetry(
      `UPDATE staged_files SET status='imported' WHERE filepath=$1`, [filePath])
    res.json({ ok: true, updated: r.rowCount })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// GET /api/intake/metadata — fetch all metadata for intake form (genres, moods, composers, etc.)
app.get('/api/intake/metadata', async (req, res) => {
  if (!pgPool) return res.status(503).json({ error: 'Database not connected' })

  try {
    // Fetch all metadata in parallel
    const [genres, subgenres, moods, mood1, composers, rmo, ksl, cowriters] = await Promise.all([
      _pgRetry(`
        SELECT DISTINCT ON (primary_genre_name)
               primary_genre_id, primary_genre_name
        FROM primary_genres
        ORDER BY primary_genre_name
      `),
      _pgRetry(`
        SELECT DISTINCT ON (sg.primary_genre_id, sg.secondary_genre_name)
               sg.secondary_genre_id, sg.primary_genre_id, sg.secondary_genre_name
        FROM secondary_genres sg
        ORDER BY sg.primary_genre_id, sg.secondary_genre_name
      `),
      _pgRetry(`
        SELECT DISTINCT ON (mood_name)
               mood_id, mood_name
        FROM moods
        ORDER BY mood_name
      `),
      _pgRetry(`
        SELECT DISTINCT ON (mood_1_name)
               mood_1_id, mood_1_name
        FROM mood_1
        ORDER BY mood_1_name
      `),
      _pgRetry(`
        SELECT DISTINCT ON (t.composer_full_id)
               t.composer_full_id, t.team_id, t.writer_detail, t.pub_detail, t.has_cowriters, t.is_jup,
               c.full_name
        FROM teams t
        LEFT JOIN composers c ON c.composer_id = t.composer_prefix
        WHERE t.composer_full_id IS NOT NULL AND t.composer_full_id != ''
        ORDER BY t.composer_full_id, t.team_id
      `),
      _pgRetry(`
        SELECT DISTINCT ON (rmo_name)
               rmo_id, rmo_name
        FROM rmo
        ORDER BY rmo_name
      `),
      _pgRetry(`
        SELECT DISTINCT ON (ksl_name)
               ksl_id, ksl_name
        FROM ksl
        ORDER BY ksl_name
      `),
      _pgRetry(`
        SELECT cowriter_id, cowriter_name, pro
        FROM cowriters
        ORDER BY cowriter_name
      `)
    ])

    // Reorganize subgenres into nested structure
    const subgenresByGenre = {}
    for (const row of subgenres.rows) {
      if (!subgenresByGenre[row.primary_genre_id]) {
        subgenresByGenre[row.primary_genre_id] = []
      }
      subgenresByGenre[row.primary_genre_id].push(row.secondary_genre_name)
    }

    res.json({
      genres: genres.rows,
      subgenres: subgenresByGenre,
      moods: moods.rows,
      mood1: mood1.rows,
      composers: composers.rows,
      rmo: rmo.rows,
      ksl: ksl.rows,
      cowriters: cowriters.rows
    })
  } catch (e) {
    console.error('[intake/metadata] error:', e.message)
    res.status(500).json({ error: e.message })
  }
})

// Import metadata from .md file and move to shipping
app.post('/api/staged-files/:id/import-metadata', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })

  // intakeIntegration was never required/instantiated anywhere in this file --
  // every reference below used to throw a ReferenceError before any response was
  // sent, so this route hung on every call. Built fresh per request (same pattern
  // as the rest of this file's cfg reads) so it always sees the current pgPool
  // and current on-disk config, rather than a reference captured once at startup
  // that would go stale across a pool reconnect.
  let intakeIntegration
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.haus-workspace-cfg.json'), 'utf8'))
    intakeIntegration = new IntakeIntegration({ query: (...a) => _pgRetry(...a) }, { cfg })
  } catch (e) {
    return res.json({ ok: false, error: 'Intake system not initialized: ' + e.message })
  }

  try {
    const { id } = req.params

    // Get the staged file record
    // Atomically claim the drop. Without this, two people importing the same
    // folder both validate and both `mv`; the loser's failed move got the folder
    // quarantined to _INVALID. A claim older than 10 minutes is treated as
    // abandoned (crashed request) and can be taken over.
    const me = req.session?.user?.username || 'unknown'
    const claim = await _pgRetry(
      `UPDATE staged_files
          SET status='processing', claimed_by=$2, claimed_at=NOW()
        WHERE id=$1
          AND (status='pending'
               OR (status='processing' AND claimed_at < NOW() - INTERVAL '10 minutes'))
        RETURNING *`, [id, me])
    if (!claim.rows.length) {
      const cur = await _pgRetry(`SELECT status, claimed_by FROM staged_files WHERE id=$1`, [id])
      if (!cur.rows.length) return res.json({ ok: false, error: 'Staged file not found' })
      const c = cur.rows[0]
      if (c.status === 'processing') {
        return res.status(409).json({ ok: false, error: `Already being imported by ${c.claimed_by || 'another user'}` })
      }
      return res.status(409).json({ ok: false, error: `Nothing to import -- this drop is already "${c.status}"` })
    }
    const record = claim.rows[0]
    const stagingPath = record.filepath
    // Put the drop back in the queue on any failure that didn't already mark it
    // invalid/shipped (guarded on status so it never clobbers those).
    const releaseClaim = (sid) => _pgRetry(
      `UPDATE staged_files SET status='pending', claimed_by=NULL, claimed_at=NULL
        WHERE id=$1 AND status='processing'`, [sid]).catch(() => {})

    // Find the .md file in the folder
    let mdFile = null
    let files = []
    try {
      files = fs.readdirSync(stagingPath)
      mdFile = files.find(f => f.endsWith('.md'))
    } catch (e) {
      console.warn('[import] Could not read folder:', stagingPath, e.message)
      await releaseClaim(id)
      return res.json({ ok: false, error: 'Could not read staging folder' })
    }

    if (!mdFile) {
      console.warn('[import] No .md file found. Files in folder:', files)
      await releaseClaim(id)
      return res.json({ ok: false, error: 'No .md file found in folder' })
    }

    // Read the .md file
    const mdPath = path.join(stagingPath, mdFile)
    let mdContent = ''
    try {
      mdContent = fs.readFileSync(mdPath, 'utf8')
    } catch (e) {
      await releaseClaim(id)
      return res.json({ ok: false, error: 'Could not read .md file: ' + e.message })
    }

    // Use the intake integration system (validates → quarantines if needed → moves → updates DB)
    const intakeResult = await intakeIntegration.processIntake(id, stagingPath, mdContent)

    if (intakeResult.success) {
      // Success response
      const metadata = intakeResult.metadata || {}

      // Insert or update titles table (matched by SKU - unique ID)
      try {
        await _pgRetry(`
          INSERT INTO titles (sku_root, title, composer_id, key, bpm, primary_genre_id, mood_1_id, ksl_id, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
          ON CONFLICT (sku_root) DO UPDATE SET
            title = EXCLUDED.title,
            composer_id = EXCLUDED.composer_id,
            key = EXCLUDED.key,
            bpm = EXCLUDED.bpm,
            primary_genre_id = EXCLUDED.primary_genre_id,
            mood_1_id = EXCLUDED.mood_1_id,
            ksl_id = EXCLUDED.ksl_id,
            updated_at = NOW()
        `, [
          intakeResult.sku,
          metadata.title || null,
          metadata.composer || null,
          metadata.key || null,
          intakeIntegration.extractBPM(metadata.tempo),
          metadata.genres || null,
          metadata.moods || null,
          metadata.ksls || null
        ])
      } catch (dbErr) {
        console.warn('[intake] Could not insert/update titles:', dbErr.message)
      }

      res.json({
        ok: true,
        sku: intakeResult.sku,
        newPath: intakeResult.newPath,
        genre: metadata.genres,
        key: metadata.key,
        bpm: intakeIntegration.extractBPM(metadata.tempo),
        warnings: intakeResult.warnings || []
      })
    } else {
      // Failure response
      if (!intakeResult.quarantined) await releaseClaim(id)
      res.status(400).json({
        ok: false,
        error: intakeResult.reason,
        errors: intakeResult.errors || [],
        warnings: intakeResult.warnings || [],
        quarantined: intakeResult.quarantined || false
      })
    }
  } catch (e) {
    console.error('[import] Unexpected error:', e.message)
    try { await _pgRetry(`UPDATE staged_files SET status='pending', claimed_by=NULL, claimed_at=NULL WHERE id=$1 AND status='processing'`, [req.params.id]) } catch {}
    res.status(500).json({ ok: false, error: e.message })
  }
})

// ─── Clients import ────────────────────────────────────────────────────────
app.post('/api/clients/import-csv', upload.single('file'), async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  if (!req.file) return res.json({ ok: false, error: 'No file provided' })

  try {
    // Ensure fm_pk has a unique constraint
    await _pgRetry(`ALTER TABLE clients ADD CONSTRAINT clients_fm_pk_unique UNIQUE (fm_pk)`).catch(() => {})

    const csv = fs.readFileSync(req.file.path, 'utf8')
    const lines = csv.trim().split('\n')
    const headers = lines[0].split(',').map(h => h.trim())

    // Was one INSERT per CSV line in a sequential loop (N+1, plus any mid-loop
    // failure left a partial import with no rollback). Parse all valid rows
    // first, then insert them in a single batched statement via unnest() --
    // same pattern already used elsewhere in this file for batch updates.
    // `inserted` still counts attempted (parsed, non-blank) rows, matching the
    // previous behavior, not actual rows affected by ON CONFLICT DO NOTHING.
    const pks = [], names = [], cities = [], states = [], countries = [], contacts = []
    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].split(',')
      const obj = {}
      headers.forEach((h, idx) => { obj[h] = (parts[idx] || '').trim() })

      const { PK, CLIENT, CITY, State, Country, Contact } = obj
      if (!PK || !CLIENT) continue

      pks.push(PK); names.push(CLIENT)
      cities.push(CITY || null); states.push(State || null)
      countries.push(Country || null); contacts.push(Contact || null)
    }

    if (pks.length) {
      await _pgRetry(
        `INSERT INTO clients (fm_pk, name, city, state, country, contact, active)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], array_fill(true, ARRAY[array_length($1::text[],1)]))
         ON CONFLICT (fm_pk) DO NOTHING`,
        [pks, names, cities, states, countries, contacts]
      )
    }
    const inserted = pks.length

    fs.unlinkSync(req.file.path)
    res.json({ ok: true, count: inserted })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// ─── Cue sheet verification (added 2026-10, separate track from EBR) ──────
// Import a cue sheet (PRO CSV or production/internal xlsx), parse it with
// cue-sheet-import.js, classify which cues are HAUS's own (via deal_publishers
// -- NOT a hardcoded guess, and NOT including sold-to-A&E imprints like "Just
// Call Me Angel Music" / "Escape The Ordinary Music", which are out of scope
// for now), match each HAUS cue against the real titles catalog, and store
// everything for review/confirmation in the Cue Sheets tab.
// Shared by both the single-file and bulk import routes. Parses one file,
// resolves/creates its episode, dedupes against a prior import of the same
// file for that episode (unless replace=true), and inserts cues + parties.
// hausPublisherNames/titlesIndex are passed in (not re-fetched per file) so a
// bulk import of many files only hits those two tables once for the batch.
const CUE_SHEET_CUE_COLS = ['cue_sheet_id', 'seq', 'title_raw', 'title_normalized', 'usage_type', 'duration',
  'is_haus_cue', 'classify_reason', 'classify_confidence', 'match_status', 'matched_sku_root', 'match_confidence']
const CUE_SHEET_PARTY_COLS = ['cue_id', 'name', 'role', 'pro', 'split_pct']
const CUE_SHEET_BULK_CHUNK = 500

// Shared batch-insert helper: builds one multi-row `INSERT ... VALUES
// (...),(...),...` per CHUNK rows (same pattern as the royalty tracker's
// insertRoyaltyLinesBulk) instead of one round-trip per row. `rowsFn` takes
// a chunk of `items` and returns the flat per-row value arrays for that
// chunk -- kept as a function (not pre-built once for all items) so a
// RETURNING-id caller can map chunk results back to their source items.
async function _bulkInsert(client, table, cols, items, rowsFn, { returning } = {}) {
  const out = []
  for (let i = 0; i < items.length; i += CUE_SHEET_BULK_CHUNK) {
    const chunk = items.slice(i, i + CUE_SHEET_BULK_CHUNK)
    if (!chunk.length) continue
    const values = [], params = []
    chunk.forEach((item, idx) => {
      const row = rowsFn(item)
      const base = idx * cols.length
      values.push(`(${cols.map((_, j) => `$${base + j + 1}`).join(',')})`)
      params.push(...row)
    })
    const sql = `INSERT INTO ${table} (${cols.join(',')}) VALUES ${values.join(',')}` + (returning ? ` RETURNING ${returning}` : '')
    const res = await client.query(sql, params)
    if (returning) out.push(...res.rows.map(r => r[returning]))
  }
  return out
}

// Shared by both the single-file and bulk import routes. Parses one file,
// resolves/creates its episode, dedupes against a prior import of the same
// file for that episode (unless replace=true), and inserts cues + parties.
// hausPublisherNames/titlesIndex are passed in (not re-fetched per file) so a
// bulk import of many files only hits those two tables once for the batch.
//
// Everything that writes (episode resolve/create, the replace-mode delete,
// the cue_sheets row, every cue + party insert) happens inside ONE
// `_pgRetryTransaction` attempt -- a connection drop partway through used to
// mean a partially-imported cue sheet with no rollback (the exact bug this
// codebase already hit once for real in the royalty tracker, see
// claude/handoff-2026-10-21-royalty-tracker-title-matching-and-safety-incident.md),
// and in replace mode it was worse: the old cue sheet was deleted BEFORE the
// new insert loop ran, so a failure there left the episode with no complete
// cue sheet at all. Now either the whole import lands or none of it does.
async function importOneCueSheet(filePath, origName, hausPublisherNames, titlesIndex, replace, importedBy) {
  const parsed = parseCueSheetFile(filePath, origName, hausPublisherNames)

  if (parsed.format === 'UNKNOWN') {
    return { ok: false, origName, error: `Unrecognized cue sheet format for "${origName}" -- not imported. Known formats: PRO cue sheet CSV, production MUSIC FINAL xlsx, internal HAUS logs (csv/xlsx).` }
  }
  if (parsed.format === 'EBR_SKIP') {
    return { ok: false, origName, error: `"${origName}" looks like an EBR registration-template export, not a cue sheet -- not imported. That belongs to the separate EBR pipeline.` }
  }
  // A recognized format that still yielded zero cues almost always means the
  // real file defeated that format's header/column detection on some layout
  // variant outside whatever sample files it was built against -- NOT that
  // this episode genuinely has no cues. Surfacing it as a plain `ok:true,
  // totalCues:0` would look identical to a legitimately empty sheet, so this
  // comes back as an explicit, reviewable failure instead.
  if (!parsed.cues.length) {
    return { ok: false, origName, error: `"${origName}" was recognized as format ${parsed.format} but 0 cues were parsed from it -- likely a layout variant this format's detection doesn't handle, not a genuinely empty cue sheet. Not imported; have someone check the file's header/column layout before retrying.` }
  }

  try {
    return await _pgRetryTransaction(async (client) => {
      // Resolve (or create) the episodes row this cue sheet belongs to --
      // keyed on (program, episode_num) so a second source for the same
      // episode (the PRO's own export, the production company's, our
      // internal log) links to the SAME episode instead of creating a
      // disconnected duplicate.
      const program = (parsed.meta.program || '').trim() || null
      const episodeNum = (parsed.meta.episodeNum || '').trim() || origName.replace(/\.[^.]+$/, '')
      let showId = await resolveShowId(client, program)
      // Added 2026-11-18: program is blank for every format that has no
      // separate show-name field at all (confirmed against real data, see
      // shows.js's extractLeadingShowCode() comment) -- fall back to a
      // leading code parsed from episode_num/episode ("AP8 8199 ..." ->
      // "AP8"), looked up in the human-maintained show_codes table. This
      // never touches the `program` column itself (stays exactly what the
      // sheet reported, blank or not) -- it only ever feeds show_id.
      let detectedShowCode = null
      if (!showId) {
        // Confirmed 2026-12-15: some formats' in-file metadata already lost
        // its separator ("AP11353W") or never had the real code leading at
        // all ("SFP10_AP9236_..." -- "SFP" isn't a show, see shows.js),
        // while the ORIGINAL FILENAME often still has it ("AP11_353W.xlsx").
        // Known codes come from show_codes itself -- this never registers a
        // new one, only matches an already-confirmed one (see
        // extractLeadingShowCode's comment for why that gate matters).
        const knownCodesRes = await client.query(`SELECT code FROM show_codes`)
        const knownCodes = knownCodesRes.rows.map(r => r.code)
        const filenameNoExt = origName.replace(/\.[^.]+$/, '')
        detectedShowCode =
          extractLeadingShowCode(parsed.meta.episodeNum || parsed.meta.episode || '', knownCodes) ||
          extractLeadingShowCode(filenameNoExt, knownCodes)
        if (detectedShowCode) {
          const mapped = await client.query(`SELECT show_name FROM show_codes WHERE code = $1`, [detectedShowCode])
          if (mapped.rows.length) showId = await resolveShowId(client, mapped.rows[0].show_name)
        }
      }
      const existingEpisode = await client.query(
        `SELECT id, show_id FROM episodes WHERE (program IS NOT DISTINCT FROM $1) AND episode_num = $2 LIMIT 1`,
        [program, episodeNum]
      )
      // Added 2026-12-02: shows/episodes can now be created by hand (POST
      // /api/shows/:id/episodes below), with program = the show's display name.
      // A later cue sheet may spell the program differently, so if the exact
      // (program, episode_num) lookup misses, fall back to (show_id,
      // episode_num) before creating anything -- otherwise the hand-made
      // episode and the imported one would be two disconnected rows.
      if (!existingEpisode.rows.length && showId) {
        const byShow = await client.query(
          `SELECT id, show_id FROM episodes WHERE show_id = $1 AND episode_num = $2 LIMIT 1`,
          [showId, episodeNum]
        )
        if (byShow.rows.length) existingEpisode.rows.push(byShow.rows[0])
      }
      let episodeId
      if (existingEpisode.rows.length) {
        episodeId = existingEpisode.rows[0].id
        // Opportunistic backfill: an existing episode from before show_id
        // existed gets linked up the next time it's touched by an import,
        // for free. Additive only -- never touches program/episode_title/etc.
        if (showId && !existingEpisode.rows[0].show_id) {
          await client.query(`UPDATE episodes SET show_id = $1 WHERE id = $2`, [showId, episodeId])
        }
      } else {
        const newEpisode = await client.query(
          `INSERT INTO episodes (program, episode_title, episode_num, air_date, show_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [program, parsed.meta.episode || null, episodeNum, parsed.meta.airDate || null, showId]
        )
        episodeId = newEpisode.rows[0].id
      }
      // Surfaced in the import result so the Cue Sheets UI can prompt right
      // there, once, for a show name -- and remember it (show_codes) so the
      // next file with this same code resolves automatically. null once
      // showId is set, whether that happened just now or on a prior import.
      const needsShowCode = !showId ? { code: detectedShowCode, episodeId } : null

      // Dedupe: re-uploading the exact same file for the same episode is an
      // easy mistake (and the UI gives no indication a sheet was already
      // imported) -- without this a resubmit silently doubles every cue.
      // Require an explicit replace=true to overwrite rather than failing
      // silently or duplicating. The delete (replace mode) and everything
      // that follows share this same transaction, so a failure anywhere
      // after the delete rolls the delete back too, instead of leaving the
      // episode with no cue sheet at all.
      const dup = await client.query(
        `SELECT id, imported_at FROM cue_sheets WHERE episode_id = $1 AND source_filename = $2 LIMIT 1`,
        [episodeId, origName]
      )
      if (dup.rows.length && !replace) {
        const err = new Error('cue sheet duplicate, not a transient failure -- do not retry')
        err.cueSheetDuplicate = dup.rows[0]
        throw err
      }
      if (dup.rows.length && replace) {
        // ON DELETE CASCADE on cue_sheet_cues/cue_sheet_cue_parties takes the
        // old cues and parties with it.
        await client.query(`DELETE FROM cue_sheets WHERE id = $1`, [dup.rows[0].id])
      }

      const sheetRow = await client.query(
        `INSERT INTO cue_sheets (episode_id, source_filename, format, cue_sheet_ref, imported_by)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [episodeId, origName, parsed.format, parsed.meta.cueSheetId || null, importedBy || null]
      )
      const cueSheetId = sheetRow.rows[0].id

      const hausCues = parsed.cues.filter(c => c.isHaus)
      // matchCueToTitles returns 'matched' | 'ambiguous' | 'unmatched', plus
      // 'suggested' (added 2026-11-11 -- a bounded, high-confidence-only
      // fuzzy tier for decoded HAUS_ filenames, see that function's own
      // comment; NOT a re-introduction of the fuzzy matching removed 2026-10
      // per Kyle). A 'suggested' cue still stores its candidate's sku_root
      // so the Confirm button is enabled in the UI, but match_status stays
      // 'suggested' (shown distinctly, amber) rather than 'matched' (green)
      // until a human actually clicks Confirm -- never silently treated as
      // matched here or anywhere downstream.
      let matchedCount = 0, unmatchedCount = 0, ambiguousCount = 0, suggestedCount = 0
      const matchResults = hausCues.map(cue => {
        const m = matchCueToTitles(cue, titlesIndex)
        if (m.status === 'matched') matchedCount++
        else if (m.status === 'ambiguous') ambiguousCount++
        else if (m.status === 'suggested') suggestedCount++
        else unmatchedCount++
        const matchedSku = (m.status === 'matched' || m.status === 'suggested') && m.candidates.length === 1 ? m.candidates[0].sku_root : null
        return { cue, status: m.status, confidence: m.confidence || null, matchedSku }
      })

      // Batch-insert every cue (chunked multi-row INSERT...RETURNING id --
      // Postgres returns RETURNING rows in the same order as the VALUES
      // list, so the ids line up 1:1 with matchResults without needing a
      // round-trip per cue), then use those ids to batch-insert every party.
      const cueIds = await _bulkInsert(
        client, 'cue_sheet_cues', CUE_SHEET_CUE_COLS, matchResults,
        mr => [cueSheetId, mr.cue.seq, mr.cue.titleRaw, mr.cue.titleNormalized, mr.cue.usage || null, mr.cue.duration || null,
          true, mr.cue.classifyReason || null, mr.cue.classifyConfidence || null, mr.status, mr.matchedSku, mr.confidence],
        { returning: 'id' }
      )

      const partyRows = []
      matchResults.forEach((mr, idx) => {
        for (const p of mr.cue.parties) partyRows.push([cueIds[idx], p])
      })
      await _bulkInsert(
        client, 'cue_sheet_cue_parties', CUE_SHEET_PARTY_COLS, partyRows,
        ([cueId, p]) => [cueId, p.name || null, p.role || null, p.pro || null, p.pct ? (parseFloat(p.pct) || null) : null]
      )

      // Added 2026-11-18, Erik: "better flagging of the same episode being
      // imported multiple times" -- the existing dedupe above only catches
      // re-uploading the EXACT SAME filename for an episode. A re-export, a
      // renamed file, or a second pass at the same episode under a different
      // name slips past that check entirely and silently doubles cue counts
      // (and downstream confirmed-$ aggregates). This does NOT block the
      // import -- multiple genuinely different real sources for one episode
      // (a PRO's own export vs. the production company's internal log) is a
      // normal, legitimate case the sibling-sheet banner already accounts
      // for -- it only surfaces the fact so a human notices and can judge
      // which case this is, same posture as needsShowCode above.
      const otherSheetsForEpisode = episodeId
        ? (await client.query(
            `SELECT id, source_filename, imported_at FROM cue_sheets WHERE episode_id = $1 AND id != $2 ORDER BY imported_at`,
            [episodeId, cueSheetId]
          )).rows
        : []

      return {
        ok: true,
        origName,
        cueSheetId,
        format: parsed.format,
        totalCues: parsed.cues.length,
        hausCues: hausCues.length,
        matched: matchedCount,
        ambiguous: ambiguousCount,
        suggested: suggestedCount,
        unmatched: unmatchedCount,
        needsShowCode,
        otherSheetsForEpisode,
      }
    }, 'cue-sheets import')
  } catch (e) {
    if (e.cueSheetDuplicate) {
      return {
        ok: false, origName,
        error: `"${origName}" was already imported for this episode (cue sheet #${e.cueSheetDuplicate.id}, imported ${e.cueSheetDuplicate.imported_at}). Pass replace=true to re-import and overwrite it.`,
        duplicateOfCueSheetId: e.cueSheetDuplicate.id,
      }
    }
    throw e
  }
}

// Import a cue sheet (PRO CSV or production/internal xlsx), parse it with
// cue-sheet-import.js, classify which cues are HAUS's own (via deal_publishers
// -- NOT a hardcoded guess, and NOT including sold-to-A&E imprints like "Just
// Call Me Angel Music" / "Escape The Ordinary Music", which are out of scope
// for now), match each HAUS cue against the real titles catalog, and store
// everything for review/confirmation in the Cue Sheets tab.
app.post('/api/cue-sheets/import', upload.single('file'), async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  if (!req.file) return res.json({ ok: false, error: 'No file provided' })

  try {
    const dealPubRows = await _pgRetry(`SELECT DISTINCT publisher_name FROM deal_publishers`, [], 'cue-sheets import deal publishers')
    const hausPublisherNames = new Set(dealPubRows.rows.map(r => (r.publisher_name || '').trim().toLowerCase()))
    const titlesRes = await _pgRetry(`SELECT sku_root, title, team_id FROM titles`, [], 'cue-sheets import titles')
    const titlesIndex = titlesRes.rows.map(t => ({ ...t, normTitle: normTitle(t.title), normTitleStrict: normTitleStrict(t.title), camelKey: titleToCamelKey(t.title) }))

    const origName = req.file.originalname || req.file.path
    const replace = req.body?.replace === 'true' || req.body?.replace === '1'
    const result = await importOneCueSheet(
      req.file.path, origName, hausPublisherNames, titlesIndex, replace,
      req.session?.user?.username
    )
    fs.unlinkSync(req.file.path)
    res.json(result)
  } catch (e) {
    console.error('[cue-sheets/import]', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// Bulk import: upload several cue sheets at once (e.g. a whole folder's worth
// of real production/PRO exports). Fetches the publisher/titles lookups ONCE
// for the whole batch rather than once per file, and processes files one at a
// time (not in parallel) so dedupe-vs-replace ordering within a batch stays
// predictable. Per-file errors (unrecognized format, duplicate, bad data)
// don't abort the batch -- every file gets its own result row in the response.
app.post('/api/cue-sheets/import-bulk', upload.array('files', 200), async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  if (!req.files || !req.files.length) return res.json({ ok: false, error: 'No files provided' })

  // 2026-11-17, real production incident: these two setup queries used to
  // run unwrapped. A Neon wake-up/connection-drop here (ECONNRESET, same
  // known failure mode _pgRetry exists for -- see standing_rules.md) used
  // to exhaust _pgRetry's retries and throw past this route's only
  // try/catch (the per-file one below), which never ran yet at this point
  // -- an unhandled rejection that left the browser's "Importing N files..."
  // button hung forever with no response ever sent, not even a clean error.
  // Caught live via Erik's own server log. Every file would have been
  // uploaded (multer already wrote them to disk) and silently never cleaned
  // up or imported -- so on this path the uploaded files are also unlinked
  // before returning the error, same as the per-file cleanup below.
  let dealPubRows, titlesRes
  try {
    dealPubRows = await _pgRetry(`SELECT DISTINCT publisher_name FROM deal_publishers`, [], 'cue-sheets import-bulk deal publishers')
    titlesRes = await _pgRetry(`SELECT sku_root, title, team_id FROM titles`, [], 'cue-sheets import-bulk titles')
  } catch (e) {
    console.error('[cue-sheets/import-bulk] setup query failed', e.message)
    for (const file of req.files) { try { fs.unlinkSync(file.path) } catch {} }
    return res.json({ ok: false, error: `Could not load publisher/title data: ${e.message}` })
  }
  const hausPublisherNames = new Set(dealPubRows.rows.map(r => (r.publisher_name || '').trim().toLowerCase()))
  const titlesIndex = titlesRes.rows.map(t => ({ ...t, normTitle: normTitle(t.title), normTitleStrict: normTitleStrict(t.title), camelKey: titleToCamelKey(t.title) }))
  const replace = req.body?.replace === 'true' || req.body?.replace === '1'
  const importedBy = req.session?.user?.username

  const results = []
  for (const file of req.files) {
    const origName = file.originalname || file.path
    try {
      results.push(await importOneCueSheet(file.path, origName, hausPublisherNames, titlesIndex, replace, importedBy))
    } catch (e) {
      console.error('[cue-sheets/import-bulk]', origName, e.message)
      results.push({ ok: false, origName, error: e.message })
    } finally {
      try { fs.unlinkSync(file.path) } catch {}
    }
  }

  res.json({
    ok: true,
    total: results.length,
    imported: results.filter(r => r.ok).length,
    failed: results.filter(r => !r.ok).length,
    results,
  })
})

app.get('/api/cue-sheets', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    // Added 2026-11-18 (UI cleanup, Erik: "collapsible shows in the
    // sidebar") -- show_name feeds the sidebar's show-grouping. COALESCE to
    // the raw e.program text when shows.name isn't available yet: show_id
    // backfill is opportunistic (only set on a NEW import or when an
    // existing episode happens to get re-matched -- see
    // importOneCueSheet's own comment), so plenty of existing episodes
    // still have show_id NULL even though program itself has always been
    // populated. This keeps every sheet groupable today, not just the ones
    // already backfilled, and the grouping only gets cleaner (fewer
    // spelling-variant splits) as show_id coverage grows over time.
    // sibling_sheet_count (added 2026-11-18 alongside the import-time
    // otherSheetsForEpisode flag -- Erik: "better flagging of the same
    // episode being imported multiple times") -- originally a correlated
    // subquery re-run once per outer row; changed 2026-12-01 (Erik: "why is
    // it taking so long for the cue sheet list to load") to a single
    // pre-aggregated subquery joined in once, same idea as the lots.lot_id
    // fix (see claude/handoff-2026-11-17-collection-load-perf-fix.md) --
    // N separate query executions replaced with one extra GROUP BY scan.
    // Still not another direct LEFT JOIN cue_sheets-to-itself, though: that
    // would fan out against the existing cue_sheet_cues join and inflate
    // cue_count/confirmed_count etc, the exact double-counting bug class
    // this codebase has hit before (cue sheets' own splitsMismatch()
    // history, the Finances "aired N times" rollup) -- the sibling counts
    // are computed in their own GROUP BY first, then joined in once per
    // cs.id, after the fan-out-prone join. NULL episode_id -> 0, not a
    // count of every other NULL-episode sheet (those aren't siblings of
    // each other, they're just unmatched) -- sib.episode_id IS NOT NULL in
    // the subquery's own WHERE, not just relying on the join condition.
    const r = await _pgRetry(`
      SELECT cs.*,
        e.program, e.episode_title AS episode, e.episode_num, e.air_date,
        COALESCE(s.name, e.program) AS show_name,
        COUNT(c.id) AS cue_count,
        COUNT(c.id) FILTER (WHERE c.match_status = 'confirmed') AS confirmed_count,
        COUNT(c.id) FILTER (WHERE c.match_status = 'unmatched') AS unmatched_count,
        COUNT(c.id) FILTER (WHERE c.match_status = 'ambiguous') AS ambiguous_count,
        COUNT(c.id) FILTER (WHERE c.match_status = 'suggested') AS suggested_count,
        COALESCE(sib.sibling_count, 0) AS sibling_sheet_count
      FROM cue_sheets cs
      LEFT JOIN episodes e ON e.id = cs.episode_id
      LEFT JOIN shows s ON s.id = e.show_id
      LEFT JOIN cue_sheet_cues c ON c.cue_sheet_id = cs.id
      LEFT JOIN (
        SELECT episode_id, COUNT(*) - 1 AS sibling_count
        FROM cue_sheets
        WHERE episode_id IS NOT NULL
        GROUP BY episode_id
      ) sib ON sib.episode_id = cs.episode_id
      GROUP BY cs.id, e.program, e.episode_title, e.episode_num, e.air_date, s.name, sib.sibling_count
      ORDER BY cs.imported_at DESC
    `, [], 'cue-sheets list')
    res.json({ ok: true, cueSheets: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Admin-only (gated above by isCueSheetDeleteRoute, not ADMIN_ROUTES -- see
// that comment). Cascades to cue_sheet_cues -> cue_sheet_cue_parties via the
// FK ON DELETE CASCADE chain, so one statement is enough.
app.delete('/api/cue-sheets/:id', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  const id = parseInt(req.params.id, 10)
  if (!id) return res.json({ ok: false, error: 'Invalid cue sheet id' })
  try {
    const r = await _pgRetry(`DELETE FROM cue_sheets WHERE id = $1`, [id], 'cue-sheets delete')
    if (!r.rowCount) return res.json({ ok: false, error: 'Cue sheet not found' })
    console.log(`[cue-sheets] ${req.session.user.username} deleted cue sheet ${id}`)
    res.json({ ok: true })
  } catch (e) {
    console.error('[cue-sheets/delete]', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// Per-cue detail: the matched title's real team_writers splits, side by side
// with what the cue sheet itself reported, so a mismatch is visible at a glance.
app.get('/api/cue-sheets/:id/cues', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    // Sibling cue sheets for the same episode (a PRO's own export, the
    // production company's, our internal log can all cover one episode) --
    // surfaced so the reviewer knows other sources exist to cross-check against.
    const sheetMeta = await _pgRetry(
      `SELECT cs.episode_id, e.program, e.episode_title, e.episode_num, e.air_date
       FROM cue_sheets cs LEFT JOIN episodes e ON e.id = cs.episode_id
       WHERE cs.id = $1`,
      [req.params.id], 'cue-sheets sheet meta'
    )
    const episode = sheetMeta.rows[0] || null
    const siblingSheets = episode?.episode_id
      ? (await _pgRetry(
          `SELECT id, source_filename, format, imported_at FROM cue_sheets
           WHERE episode_id = $1 AND id != $2 ORDER BY imported_at`,
          [episode.episode_id, req.params.id], 'cue-sheets sibling sheets'
        )).rows
      : []

    const cuesRes = await _pgRetry(
      `SELECT c.*, t.title AS matched_title, t.team_id AS matched_team_id
       FROM cue_sheet_cues c
       LEFT JOIN titles t ON t.sku_root = c.matched_sku_root
       WHERE c.cue_sheet_id = $1
       ORDER BY c.id`,
      [req.params.id], 'cue-sheets cues'
    )
    const cueIds = cuesRes.rows.map(c => c.id)
    const teamIds = [...new Set(cuesRes.rows.map(c => c.matched_team_id).filter(Boolean))]

    const partiesRes = cueIds.length
      ? await _pgRetry(`SELECT * FROM cue_sheet_cue_parties WHERE cue_id = ANY($1::int[]) ORDER BY id`, [cueIds], 'cue-sheets cue parties')
      : { rows: [] }
    const writersRes = teamIds.length
      ? await _pgRetry(`SELECT id, team_id, writer_name, pro, split_pct, ipi FROM team_writers WHERE team_id = ANY($1::text[]) ORDER BY team_id, id`, [teamIds], 'cue-sheets team writers')
      : { rows: [] }

    const flagsRes = cueIds.length
      ? await _pgRetry(`SELECT id, cue_id, mismatch_name FROM cue_writer_flags WHERE cue_id = ANY($1::int[])`, [cueIds], 'cue-sheets writer flags')
      : { rows: [] }

    // Publisher-side check for titles HAUS sold outright to A&E (added
    // 2026-11-18, Erik: "a&e owns those songs outright with the composer" --
    // the writer/composer side is unaffected by the sale, only the publisher
    // is. Convention confirmed by Erik: any sku_root ending in X/x is one of
    // these (94 titles currently, all also carry a "SOLD TO A&E" note in
    // titles.description -- see audit-ae-matches-20261118.js). The correct
    // publisher for these is the "A&E Outright" deal (see
    // create-ae-outright-deal-20261118.js), NOT deal_id=2 -- that's a
    // different, unrelated 50/50 co-pub deal that happens to use the same 3
    // publisher entities (Code Blue/Beat Street/Undercover Cues) at a
    // different percentage. Looked up by deal NAME, not a hardcoded
    // deal_id, since the id is assigned whenever that script is actually run
    // and shouldn't be guessed here.
    const aeCueIds = cuesRes.rows.filter(c => /x$/i.test(c.matched_sku_root || '')).map(c => c.id)
    const aePublishersRes = aeCueIds.length
      ? await _pgRetry(
          `SELECT dp.publisher_name, dp.pro, dp.split_pct, dp.ipi
           FROM deal_publishers dp JOIN deals d ON d.deal_id = dp.deal_id
           WHERE d.name = 'A&E Outright'`,
          [], 'cue-sheets A&E outright publishers'
        )
      : { rows: [] }
    const aeCueIdSet = new Set(aeCueIds)

    const partiesByCue = {}
    for (const p of partiesRes.rows) (partiesByCue[p.cue_id] ||= []).push(p)
    const writersByTeam = {}
    for (const w of writersRes.rows) (writersByTeam[w.team_id] ||= []).push(w)
    const flagsByCue = {}
    for (const f of flagsRes.rows) (flagsByCue[f.cue_id] ||= []).push({ id: f.id, name: f.mismatch_name })

    const cues = cuesRes.rows.map(c => ({
      ...c,
      parties: partiesByCue[c.id] || [],
      catalogWriters: c.matched_team_id ? (writersByTeam[c.matched_team_id] || []) : [],
      flags: flagsByCue[c.id] || [],   // [{id, name}] -- open writer-mismatch flags on this cue
      isAEOutright: aeCueIdSet.has(c.id),
      catalogPublishers: aeCueIdSet.has(c.id) ? aePublishersRes.rows : [],
    }))
    res.json({ ok: true, cues, episode, siblingSheets })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Confirm (or manually override) a cue's match. body: { sku_root } -- pass
// null/empty to mark it explicitly reviewed-and-no-match instead.
app.post('/api/cue-sheets/cues/:id/confirm', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const { sku_root } = req.body
    const status = sku_root ? 'confirmed' : 'rejected'
    await _pgRetry(
      `UPDATE cue_sheet_cues
       SET matched_sku_root = $1, match_status = $2, confirmed_by = $3, confirmed_at = now()
       WHERE id = $4`,
      [sku_root || null, status, req.session?.user?.username || null, req.params.id], 'cue-sheets confirm update'
    )
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Search titles for the manual-override picker (same style as other search-to-link UI in this app)
// Small, rarely-changing lookup table -- fetched once by the client and
// cached (loadWriterAliasMap() in index.html), same pattern as the RMO-moods
// map. Open to any logged-in user: it only affects a display-only mismatch
// warning on a tab (Cue Sheets) that isn't admin-gated.
app.get('/api/writer-aliases', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const r = await _pgRetry(`SELECT alias, canonical_name FROM writer_aliases ORDER BY alias`, [], 'writer-aliases list')
    res.json({ ok: true, aliases: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Fast path for the Cue Sheets "Save alias" quick-fix button (added
// 2026-11-17) -- same upsert add-writer-alias.js does, just reachable from
// the UI instead of a terminal. Still display-only: see writer_aliases
// table comment in the schema-init block above. Not admin-gated, matching
// the GET route and the rest of the (non-admin) Cue Sheets tab.
app.post('/api/writer-aliases', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const norm = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase()
    const alias = norm(req.body?.alias)
    const canonical = norm(req.body?.canonical)
    if (!alias || !canonical) return res.json({ ok: false, error: 'alias and canonical are both required' })
    if (alias === canonical) return res.json({ ok: false, error: 'alias and canonical name are the same after normalizing' })
    const r = await _pgRetry(
      `INSERT INTO writer_aliases (alias, canonical_name) VALUES ($1, $2)
       ON CONFLICT (alias) DO UPDATE SET canonical_name = EXCLUDED.canonical_name
       RETURNING alias, canonical_name`,
      [alias, canonical], 'writer-aliases upsert'
    )
    res.json({ ok: true, alias: r.rows[0] })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Added 2026-11-18 alongside the show_codes table -- see that table's
// schema comment and shows.js's extractLeadingShowCode() for the real-data
// finding that motivated this. GET lists the map (not currently used by the
// UI, but matches the writer-aliases GET/POST pair for consistency and is
// useful from a terminal); POST is the upsert the Cue Sheets import UI's
// "assign a show" prompt calls.
app.get('/api/show-codes', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const r = await _pgRetry(`SELECT code, show_name FROM show_codes ORDER BY code`, [], 'show-codes list')
    res.json({ ok: true, codes: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.post('/api/show-codes', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const code = String(req.body?.code || '').trim().toUpperCase()
    const showName = String(req.body?.show_name || '').trim()
    if (!code || !showName) return res.json({ ok: false, error: 'code and show_name are both required' })
    const r = await _pgRetry(
      `INSERT INTO show_codes (code, show_name) VALUES ($1, $2)
       ON CONFLICT (code) DO UPDATE SET show_name = EXCLUDED.show_name
       RETURNING code, show_name`,
      [code, showName], 'show-codes upsert'
    )
    res.json({ ok: true, mapping: r.rows[0] })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Applies a show name to one specific episode right now (used immediately
// after the import-time "assign a show" prompt saves a show_codes mapping,
// so the episode just imported doesn't have to wait for a future re-import
// to pick it up). Goes through the same resolveShowId() as everything else
// -- never a bespoke INSERT -- so a show name that already exists (by exact
// normalized text) links to it instead of creating a duplicate.
app.post('/api/episodes/:id/resolve-show', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const showName = String(req.body?.show_name || '').trim()
    if (!showName) return res.json({ ok: false, error: 'show_name is required' })
    const showId = await resolveShowId(pgPool, showName)
    const r = await _pgRetry(`UPDATE episodes SET show_id = $1 WHERE id = $2`, [showId, req.params.id], 'episodes resolve-show')
    if (!r.rowCount) return res.json({ ok: false, error: 'episode not found' })
    res.json({ ok: true, showId })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Create shows and episodes by hand (added 2026-12-02) ───────────────────
// Before this, shows/episodes only ever came into existence as a side effect
// of a cue-sheet import. Both routes reuse the importer's own matching so a
// hand-made row and a later import land on the SAME row:
//   - shows go through resolveShowId()/show_aliases (a name or alias that
//     already exists links to that show instead of creating a duplicate)
//   - episodes are keyed on (show_id, episode_num), which the importer now
//     also checks (see the fallback above) when its (program, episode_num)
//     lookup misses.

// POST /api/shows  { name, aliases?: [], code?, network?, producer? }
app.post('/api/shows', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const name = String(req.body?.name || '').trim()
    if (!name) return res.json({ ok: false, error: 'name is required' })
    const existing = await lookupShowId(pgPool, name)
    const showId = existing || await resolveShowId(pgPool, name)

    // Extra names it goes by. An alias already owned by a DIFFERENT show is
    // reported back, never moved -- moving it would silently re-route that
    // show's cue sheets.
    const aliasConflicts = []
    for (const a of (Array.isArray(req.body?.aliases) ? req.body.aliases : [])) {
      const owner = await lookupShowId(pgPool, a)
      if (owner && owner !== showId) { aliasConflicts.push(String(a).trim()); continue }
      if (!owner) await addShowAlias(pgPool, showId, a)
    }

    // Optional short code (e.g. "AP8") for cue-sheet formats with no program
    // field -- same show_codes table the import prompt writes to.
    let codeTaken = false
    const code = String(req.body?.code || '').trim().toUpperCase()
    if (code) {
      const saved = await pgPool.query(
        `INSERT INTO show_codes (code, show_name) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING RETURNING code`,
        [code, name]
      )
      codeTaken = !saved.rows.length
    }

    const network = req.body?.network != null ? String(req.body.network).trim() || null : undefined
    const producer = req.body?.producer != null ? String(req.body.producer).trim() || null : undefined
    if (network !== undefined || producer !== undefined) {
      await pgPool.query(
        `UPDATE shows SET network = COALESCE($1, network), producer = COALESCE($2, producer) WHERE id = $3`,
        [network ?? null, producer ?? null, showId]
      )
    }
    res.json({ ok: true, showId, existed: !!existing, aliasConflicts, codeTaken })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// PATCH /api/shows/:id  { name }  -- rename. The display name changes; the
// old name stays as an alias so existing cue sheets keep matching, and the
// new name is added as an alias too (unless another show already owns it).
app.patch('/api/shows/:id', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const showId = parseInt(req.params.id, 10)
    const name = String(req.body?.name || '').trim()
    if (!showId || !name) return res.json({ ok: false, error: 'show id and name are required' })
    const owner = await lookupShowId(pgPool, name)
    if (owner && owner !== showId) return res.json({ ok: false, error: 'another show already uses that name', otherShowId: owner })
    const r = await pgPool.query(`UPDATE shows SET name = $1 WHERE id = $2`, [name, showId])
    if (!r.rowCount) return res.json({ ok: false, error: 'show not found' })
    if (!owner) await addShowAlias(pgPool, showId, name)
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// POST /api/shows/:id/episodes  { episode_num, episode_title?, air_date? }
app.post('/api/shows/:id/episodes', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const showId = parseInt(req.params.id, 10)
    // != null (not || '') so a literal episode_num of 0 isn't treated as
    // missing -- episode_num is TEXT, and "0" is a real value some shows use.
    const episodeNum = String(req.body?.episode_num != null ? req.body.episode_num : '').trim()
    if (!showId || !episodeNum) return res.json({ ok: false, error: 'show id and episode_num are required' })
    const show = await pgPool.query(`SELECT name FROM shows WHERE id = $1`, [showId])
    if (!show.rows.length) return res.json({ ok: false, error: 'show not found' })

    const found = await pgPool.query(`SELECT id FROM episodes WHERE show_id = $1 AND episode_num = $2 LIMIT 1`, [showId, episodeNum])
    if (found.rows.length) return res.json({ ok: true, episodeId: found.rows[0].id, existed: true })

    const title = String(req.body?.episode_title || '').trim() || null
    const airDate = String(req.body?.air_date || '').trim() || null
    // UNIQUE(program, episode_num): if a row with this exact program text
    // already exists (e.g. imported before show_id existed), link it up
    // rather than failing.
    const ins = await pgPool.query(
      `INSERT INTO episodes (program, episode_title, episode_num, air_date, show_id) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (program, episode_num) DO NOTHING RETURNING id`,
      [show.rows[0].name, title, episodeNum, airDate, showId]
    )
    if (ins.rows.length) return res.json({ ok: true, episodeId: ins.rows[0].id, existed: false })
    const prior = await pgPool.query(`SELECT id, show_id FROM episodes WHERE program = $1 AND episode_num = $2`, [show.rows[0].name, episodeNum])
    if (!prior.rows.length) return res.json({ ok: false, error: 'insert conflicted but no matching row was found (unexpected)' })
    const priorRow = prior.rows[0]
    // The conflicting row may already belong to a DIFFERENT show (two shows
    // sharing display-name text is possible -- shows.name has no UNIQUE
    // constraint). Silently reporting ok:true there would be the same shape
    // of bug as the ILIKE-fallback silent mismatch fixed 2026-12-02 (see
    // claude/handoff-2026-12-02-orphan-episode-titles-import-and-matching-explainer.md)
    // -- so surface it instead of guessing.
    if (priorRow.show_id != null && priorRow.show_id !== showId) {
      return res.json({ ok: false, error: 'an episode with this title and number already exists under a different show', episodeId: priorRow.id, actualShowId: priorRow.show_id })
    }
    if (priorRow.show_id == null) {
      await pgPool.query(`UPDATE episodes SET show_id = $1 WHERE id = $2 AND show_id IS NULL`, [showId, priorRow.id])
    }
    res.json({ ok: true, episodeId: priorRow.id, existed: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// "Flag" button (added 2026-11-17) -- for a splits mismatch that's a real
// problem, not a naming variant an alias would fix. One row per (cue, name).
// `name` is now optional (2026-11-17, same day): omitting it records a
// whole-cue flag instead -- "something about this song is wrong" with
// nothing tied to one writer, e.g. a known-bad registration that can't be
// corrected because it already aired with that split. Same table, same
// review list, just a NULL mismatch_name.
app.post('/api/cue-sheets/cues/:id/flag-writer', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const name = String(req.body?.name || '').trim() || null
    const note = req.body?.note ? String(req.body.note).trim() || null : null
    if (!name && !note) return res.json({ ok: false, error: 'A note is required when flagging the whole song (no specific writer name)' })
    const ins = await _pgRetry(
      `INSERT INTO cue_writer_flags (cue_id, mismatch_name, note, flagged_by) VALUES ($1, $2, $3, $4) RETURNING id`,
      [req.params.id, name, note, req.session?.user?.username || null], 'cue-sheets flag writer'
    )
    res.json({ ok: true, id: ins.rows[0].id })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Clears a flag once someone's dealt with it (used by both the per-cue
// "unflag" control and the Flagged-mismatches review list).
// IMPORTANT: deliberately NOT under /api/cue-sheets/... -- the admin-gate
// middleware above treats every DELETE whose path starts with /cue-sheets/
// as cue-sheet deletion and requires admin (Erik's call, 2026-11-11, for
// actually deleting a cue sheet). Resolving a writer-mismatch flag is a
// routine non-admin action, so this lives under its own /writer-flags path
// instead of accidentally inheriting that gate.
app.delete('/api/writer-flags/:id', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    await _pgRetry(`DELETE FROM cue_writer_flags WHERE id = $1`, [req.params.id], 'cue-sheets flag delete')
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Review list (added 2026-11-17, Erik: "flag it ... surface it in a review
// list") -- every open (unresolved) writer-mismatch flag across all cue
// sheets, newest first, with enough context (sheet filename, cue title) to
// jump back to the right place via openCueSheetDetail(). Kept at
// /api/writer-flags (not /api/cue-sheets/flags) for the same reason as the
// DELETE route above -- GET isn't affected by the DELETE-only gate, but
// keeping both under one path is less surprising than splitting them.
app.get('/api/writer-flags', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const r = await _pgRetry(
      `SELECT f.id, f.cue_id, f.mismatch_name, f.note, f.flagged_by, f.flagged_at,
              c.cue_sheet_id, c.title_raw, cs.source_filename
       FROM cue_writer_flags f
       JOIN cue_sheet_cues c ON c.id = f.cue_id
       JOIN cue_sheets cs ON cs.id = c.cue_sheet_id
       ORDER BY f.flagged_at DESC`,
      [], 'cue-sheets flags list'
    )
    res.json({ ok: true, flags: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// "Confirm" on a writer that's on file but the cue sheet itself left blank
// (added 2026-11-18, Erik: "if the original cue sheets writer is blank i
// want to fill it in with our data to complete the record") -- looks up the
// real split from team_writers for this cue's matched title and adds it as
// a party row, tagged source='catalog_backfill' so it's still distinguishable
// later from a party that was actually on the filed cue sheet (see the
// cue_sheet_cue_parties.source comment above). Guards against adding the
// same writer twice if clicked more than once (e.g. a slow double-click).
app.post('/api/cue-sheets/cues/:id/complete-writer-from-catalog', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const name = String(req.body?.name || '').trim()
    if (!name) return res.json({ ok: false, error: 'name is required' })
    const cueRow = await _pgRetry(
      `SELECT c.id, t.team_id AS matched_team_id
       FROM cue_sheet_cues c LEFT JOIN titles t ON t.sku_root = c.matched_sku_root
       WHERE c.id = $1`,
      [req.params.id], 'cue-sheets complete-writer cue lookup'
    )
    const cue = cueRow.rows[0]
    if (!cue) return res.json({ ok: false, error: 'Cue not found' })
    if (!cue.matched_team_id) return res.json({ ok: false, error: "This cue has no matched title to pull catalog splits from" })

    const already = await _pgRetry(
      `SELECT id FROM cue_sheet_cue_parties WHERE cue_id = $1 AND lower(trim(name)) = lower(trim($2))`,
      [req.params.id, name], 'cue-sheets complete-writer dup check'
    )
    if (already.rows.length) return res.json({ ok: false, error: 'Already on this cue' })

    const w = await _pgRetry(
      `SELECT writer_name, pro, split_pct FROM team_writers WHERE team_id = $1 AND lower(trim(writer_name)) = lower(trim($2)) LIMIT 1`,
      [cue.matched_team_id, name], 'cue-sheets complete-writer catalog lookup'
    )
    if (!w.rows.length) return res.json({ ok: false, error: "Writer not found on this title's catalog splits" })
    const { writer_name, pro, split_pct } = w.rows[0]

    const ins = await _pgRetry(
      `INSERT INTO cue_sheet_cue_parties (cue_id, name, role, pro, split_pct, source)
       VALUES ($1, $2, 'C', $3, $4, 'catalog_backfill') RETURNING *`,
      [req.params.id, writer_name, pro, split_pct], 'cue-sheets complete-writer insert'
    )
    res.json({ ok: true, party: ins.rows[0] })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.get('/api/cue-sheets/title-search', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const q = `%${(req.query.q || '').trim()}%`
    const r = await _pgRetry(`SELECT sku_root, title FROM titles WHERE title ILIKE $1 ORDER BY title LIMIT 25`, [q], 'cue-sheets title search')
    res.json({ ok: true, titles: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ─── Royalty tracker/importer (added 2026-10) ──────────────────────────────
// Imports a PRO royalty statement (BMI/SESAC/ASCAP/SOCAN), matches each line
// against the titles catalog, and stores it for review/confirmation -- same
// shape as importOneCueSheet, manual-confirm only (this one involves real
// money, so there is an even stronger case than cue sheets to never
// silently write a confirmed match without a human in the loop).
//
// 2026-11-11: wrapped in `_pgRetryTransaction` + `_bulkInsert` (the pattern
// built for cue-sheets' importOneCueSheet -- see that function's own
// comment). Before this, the dedupe checks, the `royalty_statements` row,
// and every line insert were separate unwrapped `_pgRetry` calls -- a
// connection drop mid-import (e.g. chunk 40 of 70 on a real 30k-80k-line
// statement) landed a partial set of lines under a statement row that looks
// complete, with no rollback and nothing tying it back to an incomplete
// import. Flagged but not fixed in
// claude/handoff-2026-11-11-cue-sheet-import-guardrails-and-royalty-transaction-gap.md
// ("both the royalty tracker and the EBR acknowledgment importer currently
// batch inserts in groups of 500 with per-chunk retry, but neither is atomic
// across chunks"). Now either the whole statement lands -- dedupe checks,
// `royalty_statements` row, and every line -- or none of it does.
const ROYALTY_LINE_COLS = ['statement_id', 'title_raw', 'title_normalized', 'payee_name', 'payee_role', 'amount',
  'usage_type', 'country', 'work_id', 'show_name', 'episode_name', 'bonus_amount', 'match_status', 'matched_sku_root',
  'matched_episode_id', 'confirmed_by', 'confirmed_at']

function royaltyHeaderSignature(fields) {
  return crypto.createHash('sha256').update(fields.map(f => String(f).trim().toUpperCase()).join('|')).digest('hex')
}

function royaltyTemplateToMapping(t, suppliedPeriod) {
  const pc = t.period_config || {}
  return {
    headerRowIndex: t.header_row_index,
    columnMap: t.column_map,
    source: t.source,
    periodMode: pc.mode,
    periodColumn: pc.periodColumn || null,
    yearColumn: pc.yearColumn || null,
    quarterColumn: pc.quarterColumn || null,
    period: suppliedPeriod || null,
  }
}

// Resolves a file to a parsed { format, meta, lines } result, trying in
// order: (1) an explicit mapping the human is actively building for THIS
// file right now, (2) a saved royalty_format_templates match by header
// signature, re-checked for the first several raw rows of the file since
// the real header isn't always row 0 (SESAC's own marker-line convention is
// the proof), (3) the normal sniffFormat()-driven parsers. Returns one of:
//   { parsed }                                           -- resolved, ready to import
//   { unknownFormat: true, rowsPreview }                  -- genuinely new, needs a human mapping
//   { needsPeriod: true, matchedTemplateId, templateLabel } -- matched a template whose period
//                                                             can't be derived from a column and
//                                                             wasn't supplied for this import
async function resolveRoyaltyStatementParse(filePath, { manualMapping, matchedTemplateId, suppliedPeriod } = {}) {
  if (manualMapping) {
    return { parsed: parseWithManualMapping(filePath, manualMapping) }
  }
  if (matchedTemplateId) {
    const t = (await _pgRetry(`SELECT * FROM royalty_format_templates WHERE id = $1`, [matchedTemplateId], 'royalty-template by id')).rows[0]
    if (!t) return { unknownFormat: true, rowsPreview: readRawRowsPreview(filePath, 8) }
    const mapping = royaltyTemplateToMapping(t, suppliedPeriod)
    return { parsed: parseWithManualMapping(filePath, mapping), matchedTemplateId: t.id, templateLabel: t.label }
  }

  const sniffed = parseRoyaltyStatementFile(filePath)
  if (sniffed.format !== 'UNKNOWN') return { parsed: sniffed }

  const rowsPreview = readRawRowsPreview(filePath, 8)
  for (let i = 0; i < rowsPreview.length; i++) {
    const signature = royaltyHeaderSignature(rowsPreview[i])
    const found = (await _pgRetry(`SELECT * FROM royalty_format_templates WHERE header_signature = $1 LIMIT 1`, [signature], 'royalty-template lookup')).rows[0]
    if (!found) continue
    if ((found.period_config || {}).mode === 'manual' && !suppliedPeriod) {
      return { needsPeriod: true, matchedTemplateId: found.id, templateLabel: found.label }
    }
    // Use the row index where the signature actually matched in THIS file,
    // not the template's stored index -- tolerates a file with a different
    // number of leading blank/metadata lines than the one the template was
    // first built from, as long as the header row text itself is identical.
    const mapping = royaltyTemplateToMapping(found, suppliedPeriod)
    mapping.headerRowIndex = i
    return { parsed: parseWithManualMapping(filePath, mapping), matchedTemplateId: found.id, templateLabel: found.label }
  }
  return { unknownFormat: true, rowsPreview }
}

async function importOneRoyaltyStatement(filePath, origName, titlesIndex, importedBy, mappingOptions = {}) {
  const resolved = await resolveRoyaltyStatementParse(filePath, mappingOptions)
  if (resolved.unknownFormat) {
    return { ok: false, origName, unknownFormat: true, rowsPreview: resolved.rowsPreview }
  }
  if (resolved.needsPeriod) {
    return { ok: false, origName, needsPeriod: true, matchedTemplateId: resolved.matchedTemplateId, templateLabel: resolved.templateLabel }
  }
  const parsed = resolved.parsed

  try {
    const result = await _pgRetryTransaction(async (client) => {
      // Dedupe on (source, format, period), NOT filename. ASCAP's own export
      // tool names files with an opaque batch ID that carries no period at all
      // (confirmed on real files: "36077668.csv" tells you nothing about which
      // quarter it covers -- only the file's own content does). A re-download of
      // the SAME quarter gets a brand-new random filename, so filename-only dedup
      // would silently let the same money get imported twice under two
      // statement rows. Still also check filename as a secondary guard (catches
      // a literal re-upload of the identical file before its period is even
      // parsed out, and catches formats where period parsing might fail/be null).
      const dupByPeriod = parsed.meta.period
        ? await client.query(
            `SELECT id, source_filename, imported_at FROM royalty_statements WHERE source = $1 AND format = $2 AND period = $3 AND deleted_at IS NULL LIMIT 1`,
            [parsed.meta.source, parsed.format, parsed.meta.period]
          )
        : { rows: [] }
      if (dupByPeriod.rows.length) {
        const err = new Error('royalty statement duplicate (by period), not a transient failure -- do not retry')
        err.royaltyDuplicate = {
          error: `A ${parsed.meta.source} ${parsed.format} statement for period ${parsed.meta.period} was already imported as "${dupByPeriod.rows[0].source_filename}" (statement #${dupByPeriod.rows[0].id}, imported ${dupByPeriod.rows[0].imported_at}). If this is a genuine re-export of the same period (not a new period), delete the existing statement first -- re-importing both would double-count that period's money.`,
          duplicateOfStatementId: dupByPeriod.rows[0].id,
        }
        throw err
      }
      const dup = await client.query(
        `SELECT id, imported_at FROM royalty_statements WHERE source_filename = $1 AND deleted_at IS NULL LIMIT 1`,
        [origName]
      )
      if (dup.rows.length) {
        const err = new Error('royalty statement duplicate (by filename), not a transient failure -- do not retry')
        err.royaltyDuplicate = {
          error: `"${origName}" was already imported (statement #${dup.rows[0].id}, imported ${dup.rows[0].imported_at}). Delete it first to re-import.`,
          duplicateOfStatementId: dup.rows[0].id,
        }
        throw err
      }

      const statementRow = await client.query(
        `INSERT INTO royalty_statements (source, format, period, source_filename, statement_total, imported_by)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [parsed.meta.source, parsed.format, parsed.meta.period || null, origName, parsed.meta.statementTotal || 0, importedBy || null]
      )
      const statementId = statementRow.rows[0].id

      // matchLineToTitles returns 'matched' | 'ambiguous' | 'unmatched', plus
      // 'suggested' (added 2026-11-18 -- bounded fuzzy tier for HAUS-shaped
      // titles, mirroring cue sheets' matchCueToTitles -- see that
      // function's own comment and royalty-import.js's
      // _fuzzyMatchRoyaltyHausWords). A 'suggested' line still stores its
      // candidate's sku_root so the Confirm button is enabled, but
      // match_status stays 'suggested' (shown distinctly in the UI) rather
      // than 'matched' until a human actually clicks Confirm -- never
      // silently treated as matched here or anywhere downstream.
      //
      // 2026-12-01: also 'confirmed' directly out of matchLineToTitles, for
      // a KNOWN_GENERIC_ROYALTY_TITLES hit (see that file) -- a title that's
      // a blanket non-song placeholder (e.g. "AMERICAN PICKERS-CUES") but
      // real revenue from a real HAUS publisher (payee SDNYC MUSIC, same
      // relationship as the Red Bull sub-pub case). Erik's call: these are
      // accounted for in every $ total immediately (match_status =
      // 'confirmed', same as everywhere else 'confirmed' is summed) but
      // never need a human to click Confirm -- there's no specific song to
      // pick a SKU for, so matched_sku_root stays null and confirmed_by is
      // stamped 'system:known-generic-title' rather than left null (which
      // would otherwise read as "nobody has ever looked at this"), unlike a
      // real person confirming through the UI.
      let matchedCount = 0, unmatchedCount = 0, ambiguousCount = 0, suggestedCount = 0, autoConfirmedCount = 0
      const lineRows = []
      const episodeCache = new Map() // show_id -> episodes[], scoped to this one import

      for (const line of parsed.lines) {
        const m = matchLineToTitles(line, titlesIndex, parsed.format)
        if (m.status === 'matched') matchedCount++
        else if (m.status === 'ambiguous') ambiguousCount++
        else if (m.status === 'suggested') suggestedCount++
        else if (m.status === 'confirmed') autoConfirmedCount++
        else unmatchedCount++

        const matchedSku = (m.status === 'matched' || m.status === 'suggested') && m.candidates.length === 1 ? m.candidates[0].sku_root : null
        const confirmedBy = m.status === 'confirmed' ? 'system:known-generic-title' : null
        const confirmedAt = m.status === 'confirmed' ? new Date() : null

        let matchedEpisodeId = null
        try {
          const er = await resolveRoyaltyLineEpisode(client, { showNameRaw: line.showName, episodeNameRaw: line.episodeName }, episodeCache)
          matchedEpisodeId = er.matchedEpisodeId
        } catch (e) { console.warn('[royalty-episode-match] resolution failed for one line (non-fatal, falls back to unmatched):', e.message) }

        lineRows.push([statementId, line.titleRaw, line.titleNormalized, line.payeeName || null, line.payeeRole || null, line.amount,
           line.usageType || null, line.country || null, line.workId || null, line.showName || null, line.episodeName || null,
           line.bonusAmount || null, m.status, matchedSku, matchedEpisodeId, confirmedBy, confirmedAt])
      }

      await _bulkInsert(client, 'royalty_statement_lines', ROYALTY_LINE_COLS, lineRows, row => row)

      return {
        ok: true,
        origName,
        statementId,
        format: parsed.format,
        source: parsed.meta.source,
        totalLines: parsed.lines.length,
        matched: matchedCount,
        ambiguous: ambiguousCount,
        suggested: suggestedCount,
        unmatched: unmatchedCount,
        autoConfirmed: autoConfirmedCount,
        statementTotal: parsed.meta.statementTotal,
      }
    }, 'royalty-import')

    // Save a reusable template AFTER a successful import of a manually-
    // mapped, brand-new (not already-templated) format, so the NEXT file
    // with this exact header is handled with zero human steps from then on.
    // Deliberately outside the transaction above -- this is a wholly
    // separate, independent write with no atomicity requirement against the
    // statement/lines insert, same "best-effort, never block on it" posture
    // as archiveRoyaltyStatementFileToB2.
    if (result.ok && mappingOptions.manualMapping && mappingOptions.saveAsTemplate) {
      try {
        const m = mappingOptions.manualMapping
        const headerRowIndex = m.headerRowIndex || 0
        const rowsPreview = readRawRowsPreview(filePath, headerRowIndex + 1)
        const headerFields = rowsPreview[headerRowIndex]
        if (headerFields) {
          const signature = royaltyHeaderSignature(headerFields)
          const periodConfig = { mode: m.periodMode, periodColumn: m.periodColumn || null, yearColumn: m.yearColumn || null, quarterColumn: m.quarterColumn || null }
          const saved = await _pgRetry(
            `INSERT INTO royalty_format_templates (header_signature, source, label, header_row_index, column_map, period_config, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (header_signature) DO NOTHING
             RETURNING id`,
            [signature, m.source, mappingOptions.templateLabel || null, headerRowIndex, JSON.stringify(m.columnMap), JSON.stringify(periodConfig), importedBy || null],
            'royalty-template save'
          )
          if (saved.rows.length) result.savedTemplateId = saved.rows[0].id
        }
      } catch (e) {
        console.warn('[royalty-template] failed to save (non-fatal, import already committed):', e.message)
      }
    }

    return result
  } catch (e) {
    if (e.royaltyDuplicate) {
      return { ok: false, origName, ...e.royaltyDuplicate }
    }
    throw e
  }
}

// Read-only: parses the file and runs the SAME dedupe checks
// importOneRoyaltyStatement will run for real, but never writes anything.
// Lets the UI show format/period/total/match counts and surface a
// would-be-blocked duplicate BEFORE committing -- added 2026-11-11 after
// Erik asked for UI failsafes following the ASCAP_DOM/SESAC amount-parsing
// bugs found in the historical-format dry run. `duplicateBlock`, when set,
// is the exact reason the real import route would refuse this file (same
// wording importOneRoyaltyStatement's own err.royaltyDuplicate uses) --
// the UI disables its confirm button on this, since committing anyway
// would just bounce off the same check and accomplish nothing.
async function previewRoyaltyStatement(filePath, origName, titlesIndex, mappingOptions = {}) {
  const resolved = await resolveRoyaltyStatementParse(filePath, mappingOptions)
  if (resolved.unknownFormat) {
    return { ok: false, origName, unknownFormat: true, rowsPreview: resolved.rowsPreview }
  }
  if (resolved.needsPeriod) {
    return { ok: false, origName, needsPeriod: true, matchedTemplateId: resolved.matchedTemplateId, templateLabel: resolved.templateLabel }
  }
  const parsed = resolved.parsed

  let duplicateBlock = null
  const dupByPeriod = parsed.meta.period
    ? await _pgRetry(
        `SELECT id, source_filename, imported_at FROM royalty_statements WHERE source = $1 AND format = $2 AND period = $3 AND deleted_at IS NULL LIMIT 1`,
        [parsed.meta.source, parsed.format, parsed.meta.period],
        'royalty-preview dedupe-by-period'
      )
    : { rows: [] }
  if (dupByPeriod.rows.length) {
    duplicateBlock = `A ${parsed.meta.source} ${parsed.format} statement for period ${parsed.meta.period} is already imported as "${dupByPeriod.rows[0].source_filename}" (statement #${dupByPeriod.rows[0].id}, imported ${dupByPeriod.rows[0].imported_at}). Delete that statement first if this is meant to replace it.`
  } else {
    const dup = await _pgRetry(
      `SELECT id, imported_at FROM royalty_statements WHERE source_filename = $1 AND deleted_at IS NULL LIMIT 1`,
      [origName],
      'royalty-preview dedupe-by-filename'
    )
    if (dup.rows.length) {
      duplicateBlock = `"${origName}" was already imported (statement #${dup.rows[0].id}, imported ${dup.rows[0].imported_at}). Delete it first to re-import.`
    }
  }

  let matchedCount = 0, unmatchedCount = 0, ambiguousCount = 0, suggestedCount = 0, autoConfirmedCount = 0
  for (const line of parsed.lines) {
    const m = matchLineToTitles(line, titlesIndex, parsed.format)
    if (m.status === 'matched') matchedCount++
    else if (m.status === 'ambiguous') ambiguousCount++
    else if (m.status === 'suggested') suggestedCount++
    else if (m.status === 'confirmed') autoConfirmedCount++
    else unmatchedCount++
  }

  return {
    ok: true,
    origName,
    format: parsed.format,
    period: parsed.meta.period,
    totalLines: parsed.lines.length,
    matched: matchedCount,
    ambiguous: ambiguousCount,
    suggested: suggestedCount,
    unmatched: unmatchedCount,
    autoConfirmed: autoConfirmedCount,
    statementTotal: parsed.meta.statementTotal,
    duplicateBlock,
    matchedTemplateId: resolved.matchedTemplateId || null,
    templateLabel: resolved.templateLabel || null,
  }
}

// Best-effort archive of the raw statement file to B2, called AFTER a
// successful import (the money data is already safely committed to Postgres
// by the time this runs). Failure here is logged and swallowed, never
// thrown or surfaced as an import failure -- losing the archival copy is a
// lesser problem than losing the parsed line data, and B2 may simply not be
// authorized this session (manual /api/b2/authorize step, not always-on --
// see b2Auth's own declaration comment). Key is namespaced by the
// statement's own DB id, not just source_filename, because ASCAP's own
// export tool reuses opaque batch-id filenames across completely different
// quarters (confirmed in the historical-format investigation) -- an id
// prefix makes every key unique regardless.
let royaltyB2BucketIdCache = null
async function archiveRoyaltyStatementFileToB2(filePath, origName, source, statementId) {
  if (!b2Auth) return null
  try {
    let bucketId = royaltyB2BucketIdCache
    if (!bucketId) {
      const apiH = b2Auth.apiUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const br = await _b2Request({
        method: 'GET', hostname: apiH,
        urlPath: `/b2api/v3/b2_list_buckets?accountId=${b2Auth.accountId}`,
        headers: { 'Authorization': b2Auth.authorizationToken },
      })
      bucketId = (br.body.buckets || []).find(b => b.bucketName === 'haus-music')?.bucketId
      if (bucketId) royaltyB2BucketIdCache = bucketId
    }
    if (!bucketId) { console.warn('[royalty-archive] bucket haus-music not found'); return null }

    const buf = fs.readFileSync(filePath)
    const up = await _b2GetUploadUrl(bucketId)
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex')
    const safeName = String(origName).replace(/[^\w.\- ]/g, '_')
    const b2Key = `royalty-statements/${source}/${statementId}_${safeName}`
    const result = await _b2Retry({
      method: 'POST',
      hostname: up.uploadUrl.replace(/^https?:\/\/([^/]+).*/, '$1'),
      urlPath: up.uploadUrl.replace(/^https?:\/\/[^/]+/, ''),
      isBuffer: true,
      body: buf,
      headers: {
        'Authorization': up.authorizationToken,
        'X-Bz-File-Name': encodeURIComponent(b2Key).replace(/%2F/g, '/'),
        'Content-Type': 'text/csv',
        'X-Bz-Content-Sha1': sha1,
      },
    }, `royalty-archive ${safeName}`)
    const parsed = JSON.parse(result.body.toString())
    if (result.status !== 200) {
      console.warn('[royalty-archive] upload failed:', parsed?.message || `HTTP ${result.status}`)
      return null
    }
    if (parsed.contentLength !== buf.length) {
      console.warn('[royalty-archive] size mismatch after upload -- not trusting it')
      return null
    }
    await _pgRetry(`UPDATE royalty_statements SET b2_key = $1 WHERE id = $2`, [b2Key, statementId], 'royalty-archive store b2_key')
    return b2Key
  } catch (e) {
    console.warn('[royalty-archive] failed (non-fatal, import already committed):', e.message)
    return null
  }
}

app.post('/api/royalties/preview', upload.single('file'), async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  if (!req.file) return res.json({ ok: false, error: 'No file provided' })
  try {
    const titlesRes = await _pgRetry(`SELECT sku_root, title, team_id FROM titles`, [], 'royalty-preview titles index')
    const titlesIndex = titlesRes.rows.map(t => ({ ...t, normTitle: normTitle(t.title), normTitleStrict: normTitleStrict(t.title), camelKey: titleToCamelKey(t.title) }))
    const origName = req.file.originalname || req.file.path
    const mappingOptions = {
      manualMapping: req.body.manualMapping ? JSON.parse(req.body.manualMapping) : null,
      matchedTemplateId: req.body.matchedTemplateId || null,
      suppliedPeriod: req.body.period || null,
    }
    const result = await previewRoyaltyStatement(req.file.path, origName, titlesIndex, mappingOptions)
    res.json(result)
  } catch (e) {
    console.error('[royalties/preview]', e.message)
    res.json({ ok: false, error: e.message })
  } finally {
    try { fs.unlinkSync(req.file.path) } catch {}
  }
})

app.post('/api/royalties/import', upload.single('file'), async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  if (!req.file) return res.json({ ok: false, error: 'No file provided' })
  try {
    const titlesRes = await _pgRetry(`SELECT sku_root, title, team_id FROM titles`, [], 'royalty-import titles index')
    const titlesIndex = titlesRes.rows.map(t => ({ ...t, normTitle: normTitle(t.title), normTitleStrict: normTitleStrict(t.title), camelKey: titleToCamelKey(t.title) }))
    const origName = req.file.originalname || req.file.path
    const mappingOptions = {
      manualMapping: req.body.manualMapping ? JSON.parse(req.body.manualMapping) : null,
      matchedTemplateId: req.body.matchedTemplateId || null,
      suppliedPeriod: req.body.period || null,
      saveAsTemplate: req.body.saveAsTemplate === 'true',
      templateLabel: req.body.templateLabel || null,
    }
    const result = await importOneRoyaltyStatement(req.file.path, origName, titlesIndex, req.session?.user?.username, mappingOptions)
    if (result.ok) {
      const b2Key = await archiveRoyaltyStatementFileToB2(req.file.path, origName, result.source, result.statementId)
      result.archivedToB2 = !!b2Key
    }
    fs.unlinkSync(req.file.path)
    res.json(result)
  } catch (e) {
    console.error('[royalties/import]', e.message)
    res.json({ ok: false, error: e.message })
  }
})

// Bulk import -- same per-file-error-tolerant pattern as cue-sheets/import-bulk.
app.post('/api/royalties/import-bulk', upload.array('files', 200), async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  if (!req.files || !req.files.length) return res.json({ ok: false, error: 'No files provided' })

  // 2026-11-17: same unwrapped-setup-query gap found and fixed in
  // cue-sheets/import-bulk just above -- see that route's comment for the
  // real incident that caught it. Same fix here, same reason.
  let titlesRes
  try {
    titlesRes = await _pgRetry(`SELECT sku_root, title, team_id FROM titles`, [], 'royalty-import-bulk titles index')
  } catch (e) {
    console.error('[royalties/import-bulk] setup query failed', e.message)
    for (const file of req.files) { try { fs.unlinkSync(file.path) } catch {} }
    return res.json({ ok: false, error: `Could not load title data: ${e.message}` })
  }
  const titlesIndex = titlesRes.rows.map(t => ({ ...t, normTitle: normTitle(t.title), normTitleStrict: normTitleStrict(t.title), camelKey: titleToCamelKey(t.title) }))
  const importedBy = req.session?.user?.username

  const results = []
  for (const file of req.files) {
    const origName = file.originalname || file.path
    try {
      const result = await importOneRoyaltyStatement(file.path, origName, titlesIndex, importedBy)
      if (result.ok) {
        const b2Key = await archiveRoyaltyStatementFileToB2(file.path, origName, result.source, result.statementId)
        result.archivedToB2 = !!b2Key
      }
      results.push(result)
    } catch (e) {
      console.error('[royalties/import-bulk]', origName, e.message)
      results.push({ ok: false, origName, error: e.message })
    } finally {
      try { fs.unlinkSync(file.path) } catch {}
    }
  }

  res.json({
    ok: true,
    total: results.length,
    imported: results.filter(r => r.ok).length,
    failed: results.filter(r => !r.ok).length,
    results,
  })
})

app.get('/api/royalties', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const r = await _pgRetry(`
      SELECT rs.*,
        COUNT(l.id) AS line_count,
        COUNT(l.id) FILTER (WHERE l.match_status = 'confirmed') AS confirmed_count,
        COUNT(l.id) FILTER (WHERE l.match_status = 'unmatched') AS unmatched_count,
        COUNT(l.id) FILTER (WHERE l.match_status = 'ambiguous') AS ambiguous_count,
        COUNT(l.id) FILTER (WHERE l.match_status = 'suggested') AS suggested_count,
        COALESCE(SUM(l.amount), 0) AS lines_total
      FROM royalty_statements rs
      LEFT JOIN royalty_statement_lines l ON l.statement_id = rs.id
      WHERE rs.deleted_at IS NULL
      GROUP BY rs.id
      ORDER BY rs.imported_at DESC
    `, [], 'royalties list')
    res.json({ ok: true, statements: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Soft delete -- see the schema comment on deleted_at above for why this
// isn't a hard DELETE. Excluded from both the list query above and the
// dedupe checks in importOneRoyaltyStatement/previewRoyaltyStatement, so a
// genuine re-import of the same period is unblocked without losing the row.
// (Superseded a plain hard-DELETE version of this same route that was built
// independently on main on 2026-11-11 while this branch sat unreviewed --
// this soft-delete version is the one kept, 2026-11-17 merge.)
app.delete('/api/royalties/:id', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const r = await _pgRetry(
      `UPDATE royalty_statements SET deleted_at = now(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
      [req.params.id, req.session?.user?.username || null],
      'royalty-statement soft-delete'
    )
    if (!r.rows.length) return res.json({ ok: false, error: `Statement #${req.params.id} not found (or already deleted)` })
    res.json({ ok: true, id: r.rows[0].id })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Download the archived original file for a statement, if one was archived
// (see archiveRoyaltyStatementFileToB2 -- best-effort, so not every
// statement will have a b2_key, especially ones imported before this
// feature existed or imported while B2 wasn't authorized).
app.get('/api/royalties/:id/original', async (req, res) => {
  if (!pgPool) return res.status(503).json({ error: 'DB not connected' })
  if (!b2Auth) return res.status(503).json({ error: 'B2 not connected -- click "Connect B2" first' })
  try {
    const r = await _pgRetry(
      `SELECT b2_key, source_filename FROM royalty_statements WHERE id = $1`,
      [req.params.id],
      'royalty-statement original lookup'
    )
    if (!r.rows.length || !r.rows[0].b2_key) return res.status(404).json({ error: 'No archived original on file for this statement' })
    const { b2_key, source_filename } = r.rows[0]
    const downloadHost = b2Auth.downloadUrl.replace(/^https?:\/\//, '')
    const encodedKey = b2_key.split('/').map(s => encodeURIComponent(s)).join('/')
    const urlPath = `/file/haus-music/${encodedKey}`
    const dl = await _b2Get(urlPath, downloadHost, null)
    if (dl.status !== 200) return res.status(502).json({ error: `B2 download failed, HTTP ${dl.status}` })
    res.setHeader('Content-Type', 'text/csv')
    res.setHeader('Content-Disposition', `attachment; filename="${String(source_filename).replace(/"/g, '')}"`)
    res.send(dl.body)
  } catch (e) {
    console.error('[royalties/:id/original]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// Real replacement for index.html's FIN_DATA mock (FIN_DATA itself removed
// below). Deliberately does NOT invent an "active deals" figure -- there is
// no deals table in this schema at all, so that stat card is dropped rather
// than left fabricated or backed by a shortcut query. See
// claude/handoff-2026-11-11-delete-admin-gating-and-usage-summary-plan.md
// item 4 for why a real deals rollup needs its own join-path investigation
// first, out of scope here.
//
// period is a free-text field (e.g. '2024Q3') set per-statement by whichever
// PRO/parser produced it -- confirmed via the royalty_statements schema
// comment and royalty-import.js, there is no period_start/period_end DATE
// column anywhere in this schema (the original spec doc's rough sketch was
// never literally built that way). So "byPeriod" groups by that raw string,
// sorted by each period's own most recent imported_at rather than assuming
// every value parses as a calendar date -- PRO statements are typically
// quarterly anyway, not monthly, so this is also a more honest shape for a
// revenue trend than forcing it into a Jan-Dec bar chart.
app.get('/api/finances/summary', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const totalRes = await _pgRetry(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM royalty_statement_lines WHERE match_status = 'confirmed'`,
      [], 'finances total confirmed'
    )
    const bySourceRes = await _pgRetry(
      `SELECT rs.source, COALESCE(SUM(l.amount), 0) AS total
       FROM royalty_statement_lines l
       JOIN royalty_statements rs ON rs.id = l.statement_id
       WHERE l.match_status = 'confirmed'
       GROUP BY rs.source
       ORDER BY total DESC`,
      [], 'finances by source'
    )
    const byPeriodRes = await _pgRetry(
      `SELECT rs.period, COALESCE(SUM(l.amount), 0) AS total, MAX(rs.imported_at) AS last_imported_at
       FROM royalty_statement_lines l
       JOIN royalty_statements rs ON rs.id = l.statement_id
       WHERE l.match_status = 'confirmed' AND rs.period IS NOT NULL
       GROUP BY rs.period
       ORDER BY last_imported_at ASC`,
      [], 'finances by period'
    )
    const pendingRes = await _pgRetry(
      `SELECT COUNT(*) AS line_count, COALESCE(SUM(amount), 0) AS total
       FROM royalty_statement_lines
       WHERE match_status IN ('unmatched', 'ambiguous')`,
      [], 'finances pending review'
    )
    const usageRes = await _pgRetry(
      `SELECT COUNT(*) AS confirmed_cue_count FROM cue_sheet_cues WHERE match_status = 'confirmed'`,
      [], 'finances cue sheet usage count'
    )
    const recentStatementsRes = await _pgRetry(
      `SELECT id, source, format, period, source_filename, statement_total, imported_by, imported_at
       FROM royalty_statements
       ORDER BY imported_at DESC
       LIMIT 10`,
      [], 'finances recent statements'
    )
    res.json({
      ok: true,
      totalConfirmed: Number(totalRes.rows[0].total),
      bySource: bySourceRes.rows.map(r => ({ source: r.source, total: Number(r.total) })),
      byPeriod: byPeriodRes.rows.map(r => ({ period: r.period, total: Number(r.total) })),
      pendingReview: { lineCount: Number(pendingRes.rows[0].line_count), total: Number(pendingRes.rows[0].total) },
      confirmedCueUsageCount: Number(usageRes.rows[0].confirmed_cue_count),
      recentStatements: recentStatementsRes.rows,
    })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.get('/api/royalties/:id/lines', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const linesRes = await _pgRetry(
      `SELECT l.*, t.title AS matched_title, t.team_id AS matched_team_id,
              me.episode_title AS matched_episode_title, ms.name AS matched_episode_show_name
       FROM royalty_statement_lines l
       LEFT JOIN titles t ON t.sku_root = l.matched_sku_root
       LEFT JOIN episodes me ON me.id = l.matched_episode_id
       LEFT JOIN shows ms ON ms.id = me.show_id
       WHERE l.statement_id = $1
       ORDER BY l.amount DESC, l.id`,
      [req.params.id],
      'royalties lines'
    )
    // Same song in the same statement commonly repeats across many lines
    // (confirmed on real BMI data -- one title split across many per-
    // platform rows). Count OTHER still-unresolved lines sharing each line's
    // title so the UI can offer "apply this match to all N of them" instead
    // of requiring one confirm click per occurrence.
    const unresolvedCountByTitle = {}
    for (const l of linesRes.rows) {
      if (l.match_status === 'unmatched' || l.match_status === 'ambiguous') {
        unresolvedCountByTitle[l.title_normalized] = (unresolvedCountByTitle[l.title_normalized] || 0) + 1
      }
    }
    // Writer/payee validation (added 2026-11-18, BMI only -- see
    // royaltyWritersMismatch() in index.html for why every other format is
    // skipped: payee_role is only reliable for BMI's own W/P column,
    // everywhere else a publisher row can't be told apart from a writer row,
    // which is exactly the false-positive bug splitsMismatch() hit on cue
    // sheets, worse here since it's money). Same join cue sheets' own
    // /api/cue-sheets/:id/cues route uses: titles.team_id -> team_writers.
    const teamIds = [...new Set(linesRes.rows.map(l => l.matched_team_id).filter(Boolean))]
    const writersRes = teamIds.length
      ? await _pgRetry(`SELECT id, team_id, writer_name, pro, split_pct, ipi FROM team_writers WHERE team_id = ANY($1::text[]) ORDER BY team_id, id`, [teamIds], 'royalties team writers')
      : { rows: [] }
    const writersByTeam = {}
    for (const w of writersRes.rows) (writersByTeam[w.team_id] ||= []).push(w)

    const lines = linesRes.rows.map(l => ({
      ...l,
      sameTitleUnresolvedCount: Math.max(0, (unresolvedCountByTitle[l.title_normalized] || 0) - (l.match_status === 'unmatched' || l.match_status === 'ambiguous' ? 1 : 0)),
      catalogWriters: l.matched_team_id ? (writersByTeam[l.matched_team_id] || []) : [],
    }))
    res.json({ ok: true, lines })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Confirm (or manually override) a line's match -- same semantics as
// cue-sheets/cues/:id/confirm: pass null/empty sku_root for explicit
// reviewed-and-no-match. Never auto-write a confirmed status.
// Optional body.applyToAllInStatement: true also applies the SAME match to
// every OTHER line in the same statement that shares this line's
// title_normalized and is still unmatched/ambiguous (never touches a line
// someone already confirmed or rejected -- that was a separate human
// decision, not overwritten by a bulk action on a different line). This
// exists because the same song routinely appears dozens-to-hundreds of
// times in one statement (confirmed on real BMI data: one title repeated
// across many separate per-platform lines -- Hulu, Amazon Channels, Apple
// Channels, etc, each its own row) -- without this, resolving one title
// meant re-confirming it by hand once per occurrence.
app.post('/api/royalties/lines/:id/confirm', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const { sku_root, applyToAllInStatement } = req.body
    const status = sku_root ? 'confirmed' : 'rejected'
    const confirmedBy = req.session?.user?.username || null

    const lineRes = await _pgRetry(
      `SELECT statement_id, title_normalized FROM royalty_statement_lines WHERE id = $1`,
      [req.params.id],
      'royalties confirm lookup'
    )
    if (!lineRes.rows.length) return res.json({ ok: false, error: 'Line not found' })
    const { statement_id, title_normalized } = lineRes.rows[0]

    await _pgRetry(
      `UPDATE royalty_statement_lines
       SET matched_sku_root = $1, match_status = $2, confirmed_by = $3, confirmed_at = now()
       WHERE id = $4`,
      [sku_root || null, status, confirmedBy, req.params.id],
      'royalties confirm update'
    )

    let appliedToCount = 0
    if (applyToAllInStatement && title_normalized) {
      const applyRes = await _pgRetry(
        `UPDATE royalty_statement_lines
         SET matched_sku_root = $1, match_status = $2, confirmed_by = $3, confirmed_at = now()
         WHERE statement_id = $4 AND title_normalized = $5 AND id != $6
           AND match_status IN ('unmatched', 'ambiguous')`,
        [sku_root || null, status, confirmedBy, statement_id, title_normalized, req.params.id],
        'royalties confirm apply-to-all'
      )
      appliedToCount = applyRes.rowCount
    }

    res.json({ ok: true, appliedToCount })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.get('/api/royalties/title-search', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const q = `%${(req.query.q || '').trim()}%`
    const r = await _pgRetry(`SELECT sku_root, title FROM titles WHERE title ILIKE $1 ORDER BY title LIMIT 25`, [q], 'royalties title-search')
    res.json({ ok: true, titles: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// 2026-11-18: episode picker for the manual "link episode" action below.
// Searches by episode title OR show name, everyone with access to the
// (already admin-gated) Royalties tab can search -- it's catalog/episode
// metadata, not a dollar figure.
app.get('/api/royalties/episode-search', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const q = `%${(req.query.q || '').trim()}%`
    const r = await _pgRetry(
      `SELECT e.id, e.episode_title, e.episode_num, s.name AS show_name
       FROM episodes e
       JOIN shows s ON s.id = e.show_id
       WHERE e.episode_title ILIKE $1 OR s.name ILIKE $1
       ORDER BY s.name, e.episode_title
       LIMIT 25`,
      [q], 'royalties episode-search'
    )
    res.json({ ok: true, episodes: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// 2026-11-18: human-confirm action. A reviewer picked a real episode for a
// line whose show/episode text didn't auto-resolve (or was resolved wrong).
// This (a) teaches show_aliases the raw show_name -> that episode's show,
// so every future import of a line with this EXACT raw text resolves
// automatically from then on (never auto-done, see shows.js's
// lookupShowId/addShowAlias comments), and (b) retroactively re-resolves
// any other currently-unmatched line in THIS statement that shares the
// exact same raw show_name -- each one independently, via its own
// episode_name text/number, never just copied from this line's episode.
app.post('/api/royalties/lines/:id/link-episode', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  const episodeId = parseInt(req.body?.episodeId, 10)
  if (!episodeId) return res.json({ ok: false, error: 'episodeId is required' })
  try {
    const result = await _pgRetryTransaction(async (client) => {
      const lineRes = await client.query(
        `SELECT statement_id, show_name FROM royalty_statement_lines WHERE id = $1`,
        [req.params.id]
      )
      if (!lineRes.rows.length) { const e = new Error('Line not found'); e.royaltyDuplicate = null; throw e }
      const { statement_id: statementId, show_name: rawShowName } = lineRes.rows[0]

      const episodeRes = await client.query(`SELECT show_id FROM episodes WHERE id = $1`, [episodeId])
      if (!episodeRes.rows.length) throw new Error('Episode not found')
      const showId = episodeRes.rows[0].show_id

      let aliasAdded = false
      if (rawShowName && rawShowName.trim()) {
        aliasAdded = await addShowAlias(client, showId, rawShowName)
      }

      await client.query(`UPDATE royalty_statement_lines SET matched_episode_id = $1 WHERE id = $2`, [episodeId, req.params.id])

      let retroactiveCount = 0
      if (rawShowName && rawShowName.trim()) {
        const siblings = await client.query(
          `SELECT id, show_name, episode_name FROM royalty_statement_lines
           WHERE statement_id = $1 AND show_name = $2 AND matched_episode_id IS NULL AND id != $3`,
          [statementId, rawShowName, req.params.id]
        )
        const episodeCache = new Map()
        for (const sib of siblings.rows) {
          const er = await resolveRoyaltyLineEpisode(client, { showNameRaw: sib.show_name, episodeNameRaw: sib.episode_name }, episodeCache)
          if (er.matchedEpisodeId) {
            await client.query(`UPDATE royalty_statement_lines SET matched_episode_id = $1 WHERE id = $2`, [er.matchedEpisodeId, sib.id])
            retroactiveCount++
          }
        }
      }

      return { ok: true, aliasAdded, retroactiveCount }
    })
    res.json(result)
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ─── Episode reference import/lookup (added 2026-10) ───────────────────────
// Suggest-only, never auto-linked -- see api.js schema comment and
// royalty-import.js's parseEpisodeReferenceFile header for the full
// reasoning and the real match-rate verification this was built from.
const EPISODE_REF_BULK_CHUNK = 500
const EPISODE_REF_COLS = ['import_id', 'show_code', 'title_raw', 'title_normalized', 'air_date', 'month', 'season', 'year']
async function insertEpisodeReferenceRowsBulk(rows) {
  for (let i = 0; i < rows.length; i += EPISODE_REF_BULK_CHUNK) {
    const chunk = rows.slice(i, i + EPISODE_REF_BULK_CHUNK)
    const values = []
    const params = []
    chunk.forEach((row, idx) => {
      const base = idx * EPISODE_REF_COLS.length
      values.push(`(${EPISODE_REF_COLS.map((_, j) => `$${base + j + 1}`).join(',')})`)
      params.push(...row)
    })
    await _pgRetry(
      `INSERT INTO episode_reference (${EPISODE_REF_COLS.join(',')}) VALUES ${values.join(',')}`,
      params,
      'episode-reference bulk insert rows'
    )
  }
}

async function importEpisodeReference(filePath, origName, importedBy) {
  const parsed = parseEpisodeReferenceFile(filePath)
  if (!parsed.rows.length) {
    return { ok: false, origName, error: `No usable rows parsed from "${origName}" -- check it's the expected title/code/date CSV.` }
  }

  // A re-upload of the same filename (e.g. Kyle's list gets a new episode
  // added and he re-exports) REPLACES the prior import rather than
  // duplicating or erroring -- this is a reference list meant to be kept
  // current, unlike a royalty statement where re-importing the same period
  // would double-count real money.
  const existing = await _pgRetry(`SELECT id FROM episode_reference_imports WHERE source_filename = $1`, [origName], 'episode-reference dedupe lookup')
  if (existing.rows.length) {
    await _pgRetry(`DELETE FROM episode_reference_imports WHERE id = $1`, [existing.rows[0].id], 'episode-reference replace delete') // cascades to episode_reference rows
  }

  const importRow = await _pgRetry(
    `INSERT INTO episode_reference_imports (source_filename, row_count, imported_by) VALUES ($1,$2,$3) RETURNING id`,
    [origName, parsed.rows.length, importedBy || null],
    'episode-reference insert import row'
  )
  const importId = importRow.rows[0].id

  // Bulk insert, same reasoning as royalty_statement_lines above -- a real
  // reference list here can run thousands of rows.
  await insertEpisodeReferenceRowsBulk(parsed.rows.map(row =>
    [importId, row.showCode, row.titleRaw, row.titleNormalized, row.airDate, row.month, row.season, row.year]
  ))

  return { ok: true, origName, importId, rowCount: parsed.rows.length, replaced: existing.rows.length > 0 }
}

app.post('/api/episode-reference/import', upload.single('file'), async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  if (!req.file) return res.json({ ok: false, error: 'No file provided' })
  try {
    const origName = req.file.originalname || req.file.path
    const result = await importEpisodeReference(req.file.path, origName, req.session?.user?.username)
    fs.unlinkSync(req.file.path)
    res.json(result)
  } catch (e) {
    console.error('[episode-reference/import]', e.message)
    res.json({ ok: false, error: e.message })
  }
})

app.get('/api/episode-reference', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const r = await _pgRetry(`
      SELECT i.*, COUNT(e.id) AS actual_row_count
      FROM episode_reference_imports i
      LEFT JOIN episode_reference e ON e.import_id = i.id
      GROUP BY i.id
      ORDER BY i.imported_at DESC
    `, [], 'episode-reference list')
    res.json({ ok: true, imports: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Exact normalized-title suggestion lookup -- same exact-match-only posture
// as matchLineToTitles(), for the same reason: a wrong guess here points a
// human at the wrong episode. Used by the Royalties line detail view to
// show a candidate (code + air date) next to show_name/episode_name for a
// human to confirm -- this endpoint never writes anything.
app.get('/api/episode-reference/suggest', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    const titleNorm = normTitle((req.query.title || '').trim())
    if (!titleNorm) return res.json({ ok: true, candidates: [] })
    const r = await _pgRetry(
      `SELECT show_code, title_raw, air_date, season, year FROM episode_reference WHERE title_normalized = $1 ORDER BY air_date LIMIT 10`,
      [titleNorm],
      'episode-reference suggest'
    )
    res.json({ ok: true, candidates: r.rows })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ─── Schema migration: Add client_id to playlists, lots, projects ──────────
app.post('/api/db/migrate-client-ids', async (req, res) => {
  if (!pgPool) return res.json({ ok: false, error: 'DB not connected' })
  try {
    await pgPool.query(`ALTER TABLE playlists ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL`)
    await pgPool.query(`ALTER TABLE lots ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL`)
    await pgPool.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL`)
    res.json({ ok: true, message: 'Schema updated' })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// ─── Intake Draft Save/Load ────────────────────────────────────────────────
// Per-user, persisted in Postgres (table intake_drafts). This used to be one
// in-memory object: every user saw the newest draft from ANY user, and a
// restart dropped them all.
const draftUser = req => req.session?.user?.username || 'unknown'

app.post('/api/intake/draft', async (req, res) => {
  if (!pgPool) return res.status(503).json({ ok: false, error: 'Database not connected' })
  const { clientName, dropIndex, dropName, formData } = req.body
  if (!clientName || dropIndex === undefined) return res.status(400).json({ ok: false, error: 'Missing clientName or dropIndex' })

  const key = `${clientName}_${dropIndex}`
  try {
    await _pgRetry(
      `INSERT INTO intake_drafts (username, draft_key, payload, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (username, draft_key)
       DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [draftUser(req), key, JSON.stringify({ clientName, dropIndex, dropName, formData, timestamp: Date.now() })]
    )
    console.log(`[intake/draft] ${draftUser(req)} saved draft for ${clientName} drop ${dropIndex}`)
    res.json({ ok: true, message: 'Draft saved' })
  } catch (e) {
    console.error('[intake/draft] save failed:', e.message)
    res.status(500).json({ ok: false, error: e.message })
  }
})

app.get('/api/intake/draft', async (req, res) => {
  if (!pgPool) return res.status(503).json(null)
  try {
    // The calling user's own most recent draft only.
    const r = await _pgRetry(
      `SELECT payload FROM intake_drafts WHERE username = $1 ORDER BY updated_at DESC LIMIT 1`,
      [draftUser(req)]
    )
    res.json(r.rows.length ? r.rows[0].payload : null)
  } catch (e) {
    console.error('[intake/draft] load failed:', e.message)
    res.status(500).json(null)
  }
})

app.delete('/api/intake/draft/:key', async (req, res) => {
  if (!pgPool) return res.status(503).json({ ok: false, error: 'Database not connected' })
  try {
    await _pgRetry(`DELETE FROM intake_drafts WHERE username = $1 AND draft_key = $2`, [draftUser(req), req.params.key])
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message })
  }
})

// ─── Start ─────────────────────────────────────────────────────────────────
// Bind to loopback by default. cloudflared runs on this machine and reaches
// the server at http://localhost:9999 (see ~/.cloudflared/config.yml), so the
// tunnel is unaffected. Set HOST=0.0.0.0 to expose the port on the network.
const HOST = process.env.HOST || '127.0.0.1'
app.listen(PORT, HOST, () => {
  const ifaces = os.networkInterfaces()
  let localIP  = 'localhost'
  for (const iface of Object.values(ifaces)) {
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal) { localIP = addr.address; break }
    }
    if (localIP !== 'localhost') break
  }
  console.log(`\n🎵 HAUS Workspace running`)
  console.log(`   Local:   http://localhost:${PORT}`)
  console.log(`   Tunnel:  https://app.hausmusicplayer.com`)
  if (HOST !== '127.0.0.1') console.log(`   Network: http://${localIP}:${PORT}  (exposed — HOST=${HOST})`)
  console.log(`\n   Share the Tunnel URL with Kyle\n`)

  // ─── Auto-authorize B2 on startup ───────────────────────────────────────
  // Shares _b2Authorize() with the 401 auto-retry inside _b2Request -- one
  // place that knows how to get a B2 token, used both here at boot and
  // whenever the ~24h token expires mid-session (see _b2Request above).
  if (process.env.B2_APP_KEY_ID && process.env.B2_APP_KEY) {
    (async () => {
      console.log('[startup] Authorizing B2...')
      const ok = await _b2AuthorizeWithRetry()
      if (ok) {
        console.log('[startup] ✓ B2 authorized successfully')
        console.log(`[startup]   Download URL: ${b2Auth.downloadUrl}`)
      } else {
        console.error('[startup] ✗ B2 authorization failed after retries -- background watchdog will keep trying every 5 min')
      }
    })()
  } else {
    console.warn('[startup] ⚠ B2 credentials not found in environment (B2_APP_KEY_ID, B2_APP_KEY)')
  }
})
