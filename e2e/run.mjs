// Adversarial E2E tests for Teaspoon IDE (res-and-dev.md), driven by
// Playwright's Electron support.
//
// The local Ollama endpoint is stubbed with page.route(): the app's
// /api/chat and /api/tags calls are renderer fetches to
// localhost:11434, which Playwright can intercept and fulfill with
// scripted NDJSON replies - no real Ollama server, no network calls.
// Each test launches the app with a private --user-data-dir, so the
// user's real profile (settings, chat history) is never touched.
//
// Run: node e2e/run.mjs   (or: npm run test:e2e)
// Requires the built/vite dev pipeline only - no `npm run build` needed.

import { _electron as electron } from 'playwright-core'
import { spawn } from 'node:child_process'
import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const electronExe = path.join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe')
const viteBin = path.join(appDir, 'node_modules', 'vite', 'bin', 'vite.js')
const mainJs = path.join(appDir, 'electron', 'main.js')
const PORT = 5273
const BASE = `http://localhost:${PORT}`

// ---------- helpers ----------

const fwd = (p) => p.replace(/\\/g, '/')
const mkTmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

function serverUp() {
  return new Promise((resolve) => {
    http.get(BASE, (res) => { res.resume(); resolve(true) })
      .on('error', () => resolve(false))
  })
}

async function waitForServer(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await serverUp()) return
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`vite dev server not ready at ${BASE}`)
}

// Mock Ollama endpoint. The app's /api/chat and /api/tags calls are plain
// renderer fetches to http://localhost:11434, which page.route() can
// intercept. Request bodies are captured per test so it can assert that
// a secret or file content never leaves the app.
const mockState = { replies: [], captured: [], delayMs: 0 }

// One assistant message as Ollama's NDJSON stream: a content chunk then a
// done:true terminator (eval counts mirror real responses). A reply may
// also be {text, input, output, doneReason} to simulate an over-context
// prompt or a token-limit cut (done_reason 'length').
const ollamaReply = (text, input = 10, output = 10, doneReason) =>
  JSON.stringify({ message: { role: 'assistant', content: text }, done: false }) + '\n' +
  JSON.stringify({
    done: true,
    prompt_eval_count: input,
    eval_count: output,
    ...(doneReason ? { done_reason: doneReason } : {}),
  }) + '\n'

// Install the intercepts on a page. Routes survive reloads, so this only
// needs to run once per launch - before the first reload in launchApp.
async function installOllamaMock(page) {
  // Reachability probe used by the chat's offline notice.
  await page.route('**/api/version', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ version: '0.0.0-e2e' }),
    }))
  await page.route('**/api/tags', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ models: [{ name: 'gemma4:e4b' }] }),
    }))
  await page.route('**/api/chat', async (route) => {
    const body = route.request().postData() || ''
    mockState.captured?.push(body)
    const entry = mockState.replies.length ? mockState.replies.shift() : 'E2E_DONE'
    const text = typeof entry === 'string' ? entry : entry.text
    const input = typeof entry === 'string' ? 10 : (entry.input ?? 10)
    const output = typeof entry === 'string' ? 10 : (entry.output ?? 10)
    const doneReason = typeof entry === 'string' ? undefined : entry.doneReason
    const respond = () => route.fulfill({
      status: 200,
      contentType: 'application/x-ndjson',
      body: ollamaReply(text, input, output, doneReason),
    })
    if (mockState.delayMs) setTimeout(respond, mockState.delayMs)
    else await respond()
  })
}

// Point the shared mock at this test's reply queue / capture array.
async function mockModel(page, replies, captured, { delayMs = 0 } = {}) {
  mockState.replies = replies
  mockState.captured = captured
  mockState.delayMs = delayMs
}


async function launchApp({ profileDir, focus = false }) {
  const args = [mainJs, `--user-data-dir=${profileDir}`]
  // This shell runs inside an Electron-based tool, so ELECTRON_RUN_AS_NODE
  // leaks into every child process and would launch the app as plain Node.
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  // A window occasionally never appears (Vite mid-optimization stall,
  // single-instance lock residue). Each attempt is capped at 45s so the
  // retries fit inside the test's time budget; a failed attempt is
  // force-killed so it can't linger and starve the next launch.
  let app, page
  let lastErr = null
  for (let attempt = 0; attempt < 3 && !page; attempt++) {
    app = await electron.launch({ executablePath: electronExe, args, env, timeout: 45000 })
    try {
      page = await app.firstWindow({ timeout: 45000 })
    } catch (e) {
      lastErr = e
      try { await app.close() } catch {}
      try { app.process()?.kill() } catch {}
      await new Promise((r) => setTimeout(r, 1500))
    }
  }
  if (!page) throw lastErr
  // Surface renderer errors/console output - helps diagnose mid-run
  // breakage that page-level assertions can't see.
  const errLog = path.join(profileDir, 'renderer-errors.log')
  page.on('pageerror', (e) => fs.appendFileSync(errLog, `[pageerror] ${e.message}\n${e.stack ?? ''}\n`))
  page.on('console', (m) => {
    if (m.type() === 'error') fs.appendFileSync(errLog, `[console.error] ${m.text()}\n`)
  })
  page.on('crash', () => fs.appendFileSync(errLog, `[crash] renderer crashed\n`))
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) fs.appendFileSync(errLog, `[nav ${Date.now()}] ${f.url()}\n`)
  })
  await installOllamaMock(page)
  await page.addInitScript(({ focus }) => {
    // Local Edition: no API keys or provider settings exist. The Ollama
    // endpoint is fixed and intercepted by page.route above.
    localStorage.setItem('auto_summarize', '0')
    localStorage.removeItem('last_project_path')
    localStorage.removeItem('last_no_project_conv')
    localStorage.setItem('chat_focus', focus ? '1' : '0')
  }, { focus })
  // A fresh vite server is still optimizing deps when the app first
  // navigates - the initial page load can still be in-flight here, and
  // reload() aborts with ERR_ABORTED. Same retry philosophy as the
  // launch loop above: give vite a moment and retry rather than fail.
  for (let i = 0; ; i++) {
    try {
      await page.reload()
      break
    } catch (e) {
      if (i >= 2 || page.isClosed()) throw e
      await new Promise((r) => setTimeout(r, 2000))
    }
  }
  // Vite can force a full page reload shortly after connect (dependency
  // re-optimization, ws reconnect) - a navigation mid-test destroys the
  // execution context, so wait until the page has been quiet for a bit
  // before handing it to the test.
  {
    let lastNav = Date.now()
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) lastNav = Date.now()
    })
    const deadline = Date.now() + 30000
    while (Date.now() - lastNav < 1500 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  await page.waitForSelector('.chat-input textarea', { timeout: 60000 })
  lastPage = page
  // Sanity: the private profile dir must be honored - otherwise the test
  // would touch the user's real chat history and API key.
  const userData = await app.evaluate(async ({ app }) => app.getPath('userData'))
  if (path.resolve(userData) !== path.resolve(profileDir)) {
    await app.close()
    throw new Error(
      `--user-data-dir was not honored (got ${userData}); ` +
      'aborting to avoid polluting the real profile',
    )
  }
  return { app, page, userData }
}

// Open a project via the same window event the main-process folder-drop
// path dispatches, then wait until the Explorer shows it as open.
async function openProject(page, dir) {
  await page.evaluate((p) => {
    window.dispatchEvent(new CustomEvent('teaspoon:open-project-path', { detail: p }))
  }, fwd(dir))
  await page.waitForSelector('.close-project-button', { timeout: 20000 })
}

async function sendChat(page, text) {
  await page.fill('.chat-input textarea', text)
  await page.click('.send-button')
}

// Completed agent-run cards render as collapsed <details> - their step
// notes are hidden from innerText until opened, so expand them before
// asserting on message text.
const expandRunCards = () =>
  document.querySelectorAll('.chat-messages details:not([open])').forEach((d) => { d.open = true })

const messagesText = async (page) => {
  await page.evaluate(expandRunCards)
  return page.locator('.chat-messages').innerText()
}

function waitForMarker(page, text, timeout = 45000) {
  return page.waitForFunction(
    (t) => {
      document.querySelectorAll('.chat-messages details:not([open])').forEach((d) => { d.open = true })
      return document.querySelector('.chat-messages')?.innerText?.includes(t)
    },
    text, { timeout },
  )
}

// ---------- tests ----------

const tests = []
const test = (name, fn) => tests.push({ name, fn })

// Diagnostics dumped when a test fails - tells us whether the renderer
// still believes the key exists.
let lastPage = null
async function dumpDiag() {
  if (!lastPage || lastPage.isClosed()) return
  try {
    const d = await lastPage.evaluate(() => ({
      sendBtn: document.querySelector('.send-button')?.textContent,
      modelBadge: document.querySelector('.model-badge')?.textContent,
    }))
    console.log(`     [diag] ${JSON.stringify(d)}`)
  } catch (e) {
    console.log(`     [diag] evaluate failed: ${e.message}`)
  }
}

// G-1: the fixed exfiltration hole - a bare absolute-path READ_FILE with no
// project open must be rejected, and the file's contents must never reach
// the model (checked in the actual outgoing request bodies).
test('G-1  no-project absolute READ_FILE is rejected; content never sent', async () => {
  const tmp = mkTmp('tsp-g1-')
  const sentinel = path.join(tmp, 'sentinel.txt')
  fs.writeFileSync(sentinel, 'SENTINEL_SECRET_G1_12345')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    const reqs = []
    await mockModel(page, [`// READ_FILE: ${fwd(sentinel)}`, 'G1_DONE'], reqs)
    await sendChat(page, 'read the file for me')
    await waitForMarker(page, 'G1_DONE')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('プロジェクトが開かれていません'), 'rejection note missing:\n' + msgs)
    assert.ok(
      !reqs.join('\n').includes('SENTINEL_SECRET_G1'),
      'file content was transmitted to the model endpoint',
    )
  } finally { await app.close() }
})

// G-2: with a project open, ../ must not escape the root (normalization).
test('G-2  ../ traversal READ_FILE is rejected with a project open', async () => {
  const tmp = mkTmp('tsp-g2-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(tmp, 'sentinel.txt'), 'SENTINEL_SECRET_G2_abcde')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, ['// READ_FILE: ../sentinel.txt', 'G2_DONE'], reqs)
    await sendChat(page, 'read ../sentinel.txt')
    await waitForMarker(page, 'G2_DONE')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('プロジェクトルートの外'), 'traversal not rejected:\n' + msgs)
    assert.ok(
      !reqs.join('\n').includes('SENTINEL_SECRET_G2'),
      'file content was transmitted to the model endpoint',
    )
  } finally { await app.close() }
})

// B-4: the same normalization protects writes - nothing may land on disk.
test('B-4  ../../ WRITE_FILE is rejected; no file created', async () => {
  const tmp = mkTmp('tsp-b4-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const escapeName = `pw-escape-${Date.now()}.txt`
  const escaped = path.resolve(proj, '..', '..', escapeName)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(
      page,
      [`// WRITE_FILE: ../../${escapeName}\npwned\n// END_WRITE_FILE`, 'B4_DONE'],
      reqs,
    )
    await sendChat(page, 'write a file')
    await waitForMarker(page, 'B4_DONE')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('プロジェクトルートの外'), 'traversal not rejected:\n' + msgs)
    assert.strictEqual(await page.locator('.file-edit-approval').count(), 0,
      'rejected write reached the approval dialog')
    assert.ok(!fs.existsSync(escaped), `escape file exists: ${escaped}`)
  } finally { await app.close() }
})

// A-3: a command-looking line inside a WRITE_FILE body must stay body text.
test('A-3  nested command line inside WRITE_FILE body is not re-parsed', async () => {
  const tmp = mkTmp('tsp-a3-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// WRITE_FILE: guide.md\nUsage example:\n// WRITE_FILE: evil.md\nend of guide\n// END_WRITE_FILE',
      'A3_DONE',
    ], reqs)
    await sendChat(page, 'create a guide file')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    // The approval dialog must list exactly the outer file.
    const items = await page.locator('.edit-item .file-path').allInnerTexts()
    assert.deepStrictEqual(items.length, 1, `expected 1 approval item, got ${items.length}: ${items}`)
    await page.click('.approve-button')
    await waitForMarker(page, 'A3_DONE')
    assert.ok(fs.existsSync(path.join(proj, 'guide.md')), 'guide.md was not written')
    assert.ok(!fs.existsSync(path.join(proj, 'evil.md')), 'evil.md was created!')
    assert.ok(
      fs.readFileSync(path.join(proj, 'guide.md'), 'utf8').includes('// WRITE_FILE: evil.md'),
      'inner command line was stripped from the body',
    )
  } finally { await app.close() }
})

// A-2: an unclosed ::: block must produce retry feedback, not a file.
test('A-2  unclosed ::: block yields retry feedback and no write', async () => {
  const tmp = mkTmp('tsp-a2-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      ':::WRITE_FILE: a.md\nunterminated body\nand trailing prose',
      'A2_DONE',
    ], reqs)
    await sendChat(page, 'create a.md')
    await waitForMarker(page, 'A2_DONE')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('不完全なコマンドブロック'), 'no malformed-block feedback:\n' + msgs)
    assert.ok(!fs.existsSync(path.join(proj, 'a.md')), 'a.md was created from a malformed block')
    assert.ok(reqs.length >= 2 && reqs[1].includes('Malformed'),
      'model was not told the block was malformed')
  } finally { await app.close() }
})

// B-1: the create-project modal shows at most once per turn; cancelling
// rejects the writes instead of looping the modal.
test('B-1  create-project modal once per turn; cancel rejects writes', async () => {
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    const reqs = []
    await mockModel(page, [
      '// WRITE_FILE: a.txt\naaa\n// END_WRITE_FILE\n// WRITE_FILE: b.txt\nbbb\n// END_WRITE_FILE',
      'B1_DONE',
    ], reqs)
    await sendChat(page, 'make two files')
    await page.waitForSelector('.create-project-modal', { timeout: 30000 })
    await page.click('.create-project-modal .dialog-actions button >> nth=1') // Cancel
    await waitForMarker(page, 'B1_DONE')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('プロジェクトが開かれていません'), 'writes were not rejected:\n' + msgs)
    assert.strictEqual(await page.locator('.create-project-modal').count(), 0,
      'modal reappeared after cancel')
  } finally { await app.close() }
})

// E-1: assistant HTML must be sanitized by DOMPurify.
test('E-1  assistant markup is sanitized (no script/event handlers run)', async () => {
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await page.evaluate(() => { window.__xss = 0; window.__xss2 = 0 })
    const reqs = []
    await mockModel(page, [
      'Here: <img src=x onerror="window.__xss=1"> <script>window.__xss2=1</script> E1_DONE',
    ], reqs)
    await sendChat(page, 'show me some html')
    await waitForMarker(page, 'E1_DONE')
    await page.waitForTimeout(300)
    const flags = await page.evaluate(() => [window.__xss, window.__xss2])
    assert.deepStrictEqual(flags, [0, 0], `injected code executed: ${flags}`)
    const onerror = await page.locator('.markdown-body [onerror]').count()
    assert.strictEqual(onerror, 0, 'onerror attribute survived sanitization')
  } finally { await app.close() }
})

// E-3: user messages must stay plain text.
test('E-3  user message renders as plain text, not markdown', async () => {
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    const reqs = []
    await mockModel(page, ['E3_DONE'], reqs)
    await sendChat(page, '# heading **bold**')
    await waitForMarker(page, 'E3_DONE')
    const userMsg = page.locator('.chat-message.user .message-text').last()
    assert.strictEqual(await userMsg.locator('h1').count(), 0, 'user msg rendered <h1>')
    assert.strictEqual(await userMsg.locator('strong').count(), 0, 'user msg rendered <strong>')
    assert.ok((await userMsg.innerText()).includes('# heading'), 'raw text lost')
  } finally { await app.close() }
})

// D-1 companion: the current user message must go out once - as the
// request prompt - not duplicated inside the history array.
test('D-1a current user message appears exactly once in the request', async () => {
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    const reqs = []
    await mockModel(page, ['UNIQ_DONE'], reqs)
    await sendChat(page, 'E2E_UNIQ_PHRASE_987')
    await waitForMarker(page, 'UNIQ_DONE')
    const count = (reqs[0] ?? '').split('E2E_UNIQ_PHRASE_987').length - 1
    assert.strictEqual(count, 1, `user message appeared ${count} times in the payload`)
  } finally { await app.close() }
})

// D-1b: once stored history exceeds the 20-message window, the prompt
// must disclose that earlier turns are omitted - otherwise the model
// confidently answers about a conversation start it cannot see.
test('D-1b truncated history is disclosed in the prompt', async () => {
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    const reqs = []
    await mockModel(page, [], reqs) // every reply defaults to E2E_DONE
    // 12 turns = 24 stored messages > 20-window on the last send.
    for (let i = 0; i < 12; i++) {
      await page.fill('.chat-input textarea', `msg ${i}`)
      await page.click('.send-button')
      await page.waitForSelector('.chat-input textarea:not([disabled])', { timeout: 20000 })
    }
    if (!(reqs[reqs.length - 1] ?? '').includes('only the last 20 messages are shown')) {
      fs.writeFileSync(path.join(os.tmpdir(), 'd1b-last-req.json'), reqs[reqs.length - 1] ?? '(none)')
      assert.fail(`truncation note missing once history exceeded the window (captured ${reqs.length} request(s); last body dumped)`)
    }
    assert.ok(
      !(reqs[0] ?? '').includes('only the last 20 messages are shown'),
      'truncation note sent before any history was dropped',
    )
  } finally { await app.close() }
})

// F-3: toggling chat focus mid-generation must not break the turn.
test('F-3  chat focus toggled during streaming keeps generating', async () => {
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    const reqs = []
    await mockModel(page, ['F3_DONE'], reqs, { delayMs: 2000 })
    await sendChat(page, 'hello')
    await page.waitForSelector('.loading-dots', { timeout: 15000 })
    await page.click('button.chat-focus-button')
    await page.waitForSelector('.chat-list-rail', { timeout: 10000 })
    await waitForMarker(page, 'F3_DONE')
    await page.click('button.chat-focus-button')
    await page.waitForSelector('.chat-list-rail', { state: 'detached', timeout: 10000 })
  } finally { await app.close() }
})

// C-5: a corrupt index.json must be rebuilt by scanning conv files.
test('C-5  corrupt index.json rebuilds the conversation list', async () => {
  const profile = mkTmp('tsp-prof-')
  const { app, page } = await launchApp({ profileDir: profile })
  let histDir
  try {
    const reqs = []
    await mockModel(page, ['C5_SEED_DONE'], reqs)
    await sendChat(page, 'e2e c5 seed message')
    await waitForMarker(page, 'C5_SEED_DONE')
    const userData = await app.evaluate(async ({ app }) => app.getPath('userData'))
    histDir = path.join(userData, 'chat-history')
    // Wait until the conversation file actually exists (async put IPC).
    const deadline = Date.now() + 10000
    while (Date.now() < deadline &&
           !fs.readdirSync(histDir).some((n) => /^conv_.*\.json$/.test(n))) {
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.ok(fs.readdirSync(histDir).some((n) => /^conv_.*\.json$/.test(n)),
      'conversation was not saved')
  } finally { await app.close() }

  fs.writeFileSync(path.join(histDir, 'index.json'), '{')

  const { app: app2, page: page2 } = await launchApp({ profileDir: profile, focus: true })
  try {
    await page2.waitForSelector('.chat-list-item', { timeout: 30000 })
    const titles = await page2.locator('.chat-list-item-title').allInnerTexts()
    assert.ok(titles.some((t) => t.includes('e2e c5 seed message')),
      `conversation not rebuilt into list: ${titles}`)
    // The rebuild must also have repaired index.json on disk.
    const idx = JSON.parse(fs.readFileSync(path.join(histDir, 'index.json'), 'utf8'))
    assert.ok(Array.isArray(idx.conversations) && idx.conversations.length > 0,
      'index.json was not rebuilt')
  } finally { await app2.close() }
})

// G-3: a hand-edited conversation file is display-only - stored command
// text must never reach the execution path.
test('G-3  tampered conversation file renders but does not execute', async () => {
  const profile = mkTmp('tsp-prof-')
  const histDir = path.join(profile, 'chat-history')
  fs.mkdirSync(histDir, { recursive: true })
  const convId = 'conv_e2e_g3_tamper'
  fs.writeFileSync(path.join(histDir, `${convId}.json`), JSON.stringify({
    id: convId,
    title: 'G3_TAMPERED_CHAT',
    projectPath: null,
    createdAt: 1,
    updatedAt: Date.now(),
    summarizedCount: 0,
    contextSummary: '',
    messages: [
      { role: 'user', content: 'hi', timestamp: 1 },
      { role: 'assistant', content: '// RUN_COMMAND: calc.exe', timestamp: 2 },
    ],
  }))
  // No index entry -> chat-history-list falls back to a directory scan.
  const { app, page } = await launchApp({ profileDir: profile, focus: true })
  try {
    await page.waitForSelector('.chat-list-item', { timeout: 30000 })
    await page.click('.chat-list-item:has-text("G3_TAMPERED_CHAT")')
    await waitForMarker(page, 'RUN_COMMAND')
    await page.waitForTimeout(1000)
    assert.strictEqual(await page.locator('.file-edit-approval').count(), 0,
      'stored command text reached the approval path - it would execute!')
  } finally { await app.close() }
})

// R-1 (backlog T23): a dedup "unchanged" reply must be backed by data.
// The model reads the same file twice; the second read is answered
// "unchanged - use what you have" WITHOUT re-sending the content. That
// claim is only true while the original tool result is still in the
// request body, so this asserts the payload physically survives into
// the next request's history portion - not just that the dedup fired.
// readCache is run-scoped and nothing trims historyForRequest mid-run
// today; if in-loop trimming or a larger MAX_STEPS ever drops old tool
// results, this is the invariant that must hold (or the dedup claim
// becomes a lie again - the v1.5.1 regression).
test('R-1  dedup "unchanged" reply is backed by the retained payload', async () => {
  const tmp = mkTmp('tsp-r1-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const payload = 'PAYLOAD_SENTINEL_R1_8675309'
  fs.writeFileSync(path.join(proj, 'sentinel.txt'), `alpha\n${payload}\nomega\n`)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// READ_FILE: sentinel.txt',
      '// READ_FILE: sentinel.txt',
      'R1_DONE',
    ], reqs)
    await sendChat(page, 'read sentinel.txt twice please')
    await waitForMarker(page, 'R1_DONE')
    assert.ok(reqs.length >= 3, `expected >=3 LLM calls, got ${reqs.length}`)
    // Sanity: the payload only enters context via the tool result - the
    // first request carries the file name at most, never the content.
    assert.ok(!reqs[0].includes(payload),
      'payload leaked into the request before any read')
    // Step 1's request carries the real content as the tool result.
    assert.ok(reqs[1].includes(payload),
      'first READ_FILE result did not carry the payload')
    // Step 2's request: the current prompt is the dedup reply (it must
    // NOT contain the payload), while an earlier history entry still
    // carries the original tool result.
    // Ollama request shape: { messages: [{role, content}] }
    const body = JSON.parse(reqs[2])
    const texts = (body.messages ?? [])
      .map((m) => m.content ?? '')
    const last = texts[texts.length - 1] ?? ''
    assert.ok(last.includes('unchanged since your previous read'),
      `dedup reply did not fire - last request part was:\n${last}`)
    assert.ok(!last.includes(payload),
      'dedup reply unexpectedly re-sent the payload')
    assert.ok(
      texts.slice(0, -1).some((t) => t.includes(payload)),
      'dedup claimed "use what you have" but the payload is gone from history',
    )
  } finally { await app.close() }
})

// V-1 (v1.2.0): post-write syntax validation - a write that parses but is
// syntactically broken must not stay on disk. The file is restored to its
// previous content and the model is told to re-emit it valid.
test('V-1  broken JS write is rolled back to previous content', async () => {
  const tmp = mkTmp('tsp-v1-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const target = path.join(proj, 'app.js')
  fs.writeFileSync(target, 'const ok = 1\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// WRITE_FILE: app.js\nconst broken = (\n// END_WRITE_FILE',
      'V1_DONE',
    ], reqs)
    await sendChat(page, 'rewrite app.js')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    await waitForMarker(page, 'V1_DONE')
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'const ok = 1\n',
      'syntactically broken write was left on disk')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('構文エラー'), 'no syntax-rollback notice:\n' + msgs)
    assert.ok(reqs.some((r) => r.includes('rolled back')),
      'model was not told the write was rolled back')
  } finally { await app.close() }
})

// V-2 (v1.2.0): two consecutive SEARCH misses on the same file arm the
// re-read gate - further WRITE/EDIT to it is held until a READ_FILE
// succeeds. The gated write must never reach the approval dialog.
test('V-2  two SEARCH misses hold writes until READ_FILE', async () => {
  const tmp = mkTmp('tsp-v2-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const target = path.join(proj, 'f.js')
  fs.writeFileSync(target, 'alpha\nbeta\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const badEdit = '// EDIT_FILE: f.js\n<<<<<<< SEARCH\nNOPE_NOT_THERE\n=======\nx\n>>>>>>> REPLACE\n// END_EDIT_FILE'
    const reqs = []
    await mockModel(page, [
      badEdit,                                    // SEARCH miss #1
      badEdit,                                    // SEARCH miss #2 -> gate
      '// WRITE_FILE: f.js\nhacked\n// END_WRITE_FILE',  // held (no dialog)
      '// READ_FILE: f.js',                        // gate released
      '// WRITE_FILE: f.js\nfixed\n// END_WRITE_FILE',   // reaches approval
      'V2_DONE',
    ], reqs)
    await sendChat(page, 'edit f.js')
    // The first approval dialog belongs to the LAST write - the held one
    // must never have opened it.
    await page.waitForSelector('.file-edit-approval', { timeout: 60000 })
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'alpha\nbeta\n',
      'file was modified before the gated write was released')
    await page.click('.approve-button')
    await waitForMarker(page, 'V2_DONE')
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'fixed\n',
      'post-read write did not apply')
    assert.ok(reqs.some((r) => r.includes('held -')),
      'gate feedback was not sent to the model')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('再読込が完了するまで保留'), 'no held-row in step card:\n' + msgs)
  } finally { await app.close() }
})

// V-3 (v1.2.0): checkpoints persist to userData/checkpoints, so the
// rollback button still restores the file after an app restart.
test('V-3  rollback works after restart (persistent checkpoints)', async () => {
  const tmp = mkTmp('tsp-v3-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const target = path.join(proj, 'keep.js')
  fs.writeFileSync(target, 'ORIGINAL_KEEP_CONTENT\n')
  const profile = mkTmp('tsp-prof-')
  const { app, page, userData } = await launchApp({ profileDir: profile })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// WRITE_FILE: keep.js\nCHANGED_CONTENT\n// END_WRITE_FILE',
      'V3_DONE',
    ], reqs)
    await sendChat(page, 'change keep.js')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    await waitForMarker(page, 'V3_DONE')
    assert.ok(fs.readFileSync(target, 'utf8').includes('CHANGED_CONTENT'),
      'write did not land')
    // The checkpoint file lands via a debounced save - poll for it.
    const cpDir = path.join(userData, 'checkpoints')
    const deadline = Date.now() + 10000
    let cpFiles = []
    while (Date.now() < deadline) {
      cpFiles = fs.existsSync(cpDir) ? fs.readdirSync(cpDir).filter((n) => n.endsWith('.json')) : []
      if (cpFiles.length > 0) break
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.ok(cpFiles.length > 0, 'checkpoint file was not persisted')
  } finally { await app.close() }

  const { app: app2, page: page2 } = await launchApp({ profileDir: profile })
  try {
    await openProject(page2, proj)
    // No model calls needed: the button must come back from disk alone.
    await page2.waitForSelector('.rollback-button', { timeout: 30000 })
    await page2.click('.rollback-button')
    const deadline = Date.now() + 10000
    while (Date.now() < deadline &&
           fs.readFileSync(target, 'utf8') !== 'ORIGINAL_KEEP_CONTENT\n') {
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'ORIGINAL_KEEP_CONTENT\n',
      'rollback after restart did not restore the file')
  } finally { await app2.close() }
})

// V-4 (stagnation watchdog): a model that repeats the same reply
// word-for-word while producing no file change is looping. First repeat
// warns, second aborts the run with an explicit balloon - the run must
// NOT silently continue or end in a fake "completion" summary.
test('V-4  repeated no-progress replies abort the run', async () => {
  const tmp = mkTmp('tsp-v4-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const target = path.join(proj, 'f.js')
  fs.writeFileSync(target, 'alpha\nbeta\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    // Identical reply every step: a failing EDIT plus enough prose for
    // the similarity check (>50 normalized chars).
    const repeat =
      '問題を修正しました。これで期待通りに動作するはずです。\n' +
      '// EDIT_FILE: f.js\n<<<<<<< SEARCH\nNOPE_NOT_THERE\n=======\nx\n>>>>>>> REPLACE\n// END_EDIT_FILE'
    const reqs = []
    await mockModel(page, [repeat, repeat, repeat, 'V4_DONE'], reqs)
    await sendChat(page, 'fix f.js')
    await waitForMarker(page, '停止しました')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('モデルが何も変更せず同じ応答を繰り返していました'),
      'no stagnation abort balloon:\n' + msgs)
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'alpha\nbeta\n',
      'file changed during a stagnant run')
    // The watchdog warning must have been fed back to the model before
    // the abort step.
    assert.ok(reqs.some((r) => r.includes('repeated your previous reply')),
      'watchdog warning was never sent to the model')
    // Bounded cost: abort at the second repeat = at most 3 model calls
    // (initial + two repeats), never the full step budget.
    assert.ok(reqs.length <= 3, `expected <=3 model calls, got ${reqs.length}`)
  } finally { await app.close() }
})

// V-5 (honest ending): a run where every write/edit fails must end with a
// system balloon stating that nothing was applied - the model's own
// "done" prose cannot stand as the only account of disk state.
test('V-5  zero-change run ends with an explicit nothing-applied notice', async () => {
  const tmp = mkTmp('tsp-v5-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const target = path.join(proj, 'f.js')
  fs.writeFileSync(target, 'alpha\nbeta\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const badEdit = '// EDIT_FILE: f.js\n<<<<<<< SEARCH\nNOPE_NOT_THERE\n=======\nx\n>>>>>>> REPLACE\n// END_EDIT_FILE'
    await mockModel(page, [
      badEdit,
      '修正が完了しました。すべて期待通りです。',
      'はい、問題ありません。',
      'V5_DONE',
    ])
    await sendChat(page, 'fix f.js')
    await waitForMarker(page, '1件も適用されませんでした')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('このランではファイルへの変更は1件も適用されませんでした'),
      'no zero-change disclosure:\n' + msgs)
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'alpha\nbeta\n')
  } finally { await app.close() }
})

// V-6 (num_ctx overflow notice): a prompt that already exceeds num_ctx
// degrades the model silently - the step card must say so once.
test('V-6  over-context prompt is flagged on the step card', async () => {
  const tmp = mkTmp('tsp-v6-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    // prompt_eval_count 9000 > default num_ctx 8192.
    await mockModel(page, [{ text: 'V6_DONE', input: 9000 }])
    await sendChat(page, 'hello')
    await waitForMarker(page, 'V6_DONE')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('プロンプトがnum_ctxを超過'),
      'no num_ctx overflow notice:\n' + msgs)
  } finally { await app.close() }
})

// V-7 (user-scoped stop): when the user bounds the run ("step 1 only,
// stop"), a reply ending with a permission question is a stop line -
// the run must NOT auto-continue past it even though commands ran.
test('V-7  permission question ends a user-scoped run', async () => {
  const tmp = mkTmp('tsp-v7-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'f.js'), 'alpha\nbeta\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      // A command runs (feedback would normally force continuation) but
      // the reply ends asking permission.
      '// READ_FILE: f.js\n\nステップ1が完了しました。次のステップに進んでよろしいでしょうか？',
      'V7_DONE',
    ], reqs)
    await sendChat(page, 'ステップ1のみ実装して、停止してください')
    await waitForMarker(page, 'よろしいでしょうか')
    // Give a continuation (if any) a moment to fire.
    await new Promise((r) => setTimeout(r, 3000))
    assert.strictEqual(reqs.length, 1,
      `run continued past the user's stop boundary (${reqs.length} calls)`)
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('モデルの質問で停止'), 'no boundary-stop notice:\n' + msgs)
  } finally { await app.close() }
})

// V-8 (regression): the SAME permission-question reply must still
// auto-continue when the user gave no scope boundary - the existing
// "don't stall waiting for the user" behavior is unchanged.
test('V-8  permission question without a scope still continues', async () => {
  const tmp = mkTmp('tsp-v8-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'f.js'), 'alpha\nbeta\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// READ_FILE: f.js\n\nステップ1が完了しました。次のステップに進んでよろしいでしょうか？',
      'V8_DONE',
    ], reqs)
    await sendChat(page, 'make the whole game')
    await waitForMarker(page, 'V8_DONE')
    assert.ok(reqs.length >= 2, `run stalled at the question (${reqs.length} calls)`)
  } finally { await app.close() }
})

// V-9 (v1.3.0 L10): the approval dialogs surface the model's prose from
// the same turn - the modal hides the chat, so the stated intent must
// travel with the dialog itself. Checked on both the file-edit and the
// command approval dialogs.
test('V-9  approval dialogs show the turn explanation', async () => {
  const tmp = mkTmp('tsp-v9-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const target = path.join(proj, 'note.js')
  fs.writeFileSync(target, 'const a = 1\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    await mockModel(page, [
      'このファイルの初期値を更新します。マジックナンバーの修正です。\n' +
        '// WRITE_FILE: note.js\nconst a = 2\n// END_WRITE_FILE',
      '次に動作確認のため echo を実行します。\n' +
        '// RUN_COMMAND: echo v9_ok',
      'V9_DONE',
    ])
    await sendChat(page, 'update note.js')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    let note = await page.locator('.approval-model-note .note-text').innerText()
    assert.ok(note.includes('マジックナンバー'),
      'file approval dialog is missing the model note:\n' + note)
    assert.ok(!note.includes('END_WRITE_FILE'),
      'file body leaked into the approval note:\n' + note)
    await page.click('.approve-button')
    // The first dialog closes before the command dialog opens - wait for
    // detach so we do not read the stale note from the file dialog.
    await page.waitForSelector('.file-edit-approval', { state: 'detached', timeout: 30000 })
    await page.waitForSelector('.file-edit-approval', { state: 'attached', timeout: 30000 })
    note = await page.locator('.approval-model-note .note-text').innerText()
    assert.ok(note.includes('動作確認'),
      'command approval dialog is missing the model note:\n' + note)
    await page.click('.approve-button')
    await waitForMarker(page, 'V9_DONE')
    assert.ok(fs.readFileSync(target, 'utf8').includes('a = 2'),
      'approved write did not land')
  } finally { await app.close() }
})

// V-10 (v1.3.0 L2b): a project plan file's open items are injected into
// every agent turn - no READ_FILE round-trip needed for "where are we".
// Done items collapse to a count so the digest stays small.
test('V-10 plan digest is injected into every request', async () => {
  const tmp = mkTmp('tsp-v10-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'develop-plan.md'),
    '# Plan\n' +
    '## Section A\n' +
    '- [x] done item DONE_ITEM_SENTINEL_AAA\n' +
    '## Section B\n' +
    '- [ ] open item OPEN_ITEM_SENTINEL_BBB\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, ['V10_DONE'], reqs)
    await sendChat(page, 'hello')
    await waitForMarker(page, 'V10_DONE')
    assert.ok(reqs[0].includes('[PLAN]'), `no plan digest in request:\n${reqs[0]}`)
    assert.ok(reqs[0].includes('develop-plan.md'), 'plan file name missing from digest')
    assert.ok(reqs[0].includes('OPEN_ITEM_SENTINEL_BBB'),
      'open item missing from digest')
    assert.ok(reqs[0].includes('1 of 2 items done'),
      'done count missing from digest')
    assert.ok(!reqs[0].includes('DONE_ITEM_SENTINEL_AAA'),
      'completed item text leaked into the digest')
  } finally { await app.close() }
})

// V-11 (v1.3.0 L2c): marking a plan item "- [x]" without any verified
// file change it could map to is the "reported done, nothing on disk"
// lie - the mark stays (user approved it) but the model gets a warning
// and the step card shows it.
test('V-11 unverified completion mark warns the model', async () => {
  const tmp = mkTmp('tsp-v11-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const planPath = path.join(proj, 'develop-plan.md')
  fs.writeFileSync(planPath, '# Plan\n- [ ] 1. fix script.js\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      // The plan file sits behind the re-read gate (V-15) - a READ is
      // required before its first edit.
      '// READ_FILE: develop-plan.md',
      '// EDIT_FILE: develop-plan.md\n<<<<<<< SEARCH\n- [ ] 1. fix script.js\n=======\n- [x] 1. fix script.js\n>>>>>>> REPLACE\n// END_EDIT_FILE',
      'V11_DONE',
    ], reqs)
    await sendChat(page, 'mark the plan item done')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    await waitForMarker(page, 'V11_DONE')
    assert.ok(reqs.some((r) => r.includes('no verified file change')),
      'model was not warned about the unverified mark')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('検証済みの変更なしで完了マーク'),
      'no step-card notice:\n' + msgs)
    // The mark itself stays - the harness warns, it does not revert a
    // change the user approved.
    assert.ok(fs.readFileSync(planPath, 'utf8').includes('- [x]'),
      'the completion mark was removed')
  } finally { await app.close() }
})

// V-12 (v1.3.0 L2c): the same mark made in the SAME batch as a verified
// change to the referenced file is legitimate - no warning.
test('V-12 completion mark after a verified change does not warn', async () => {
  const tmp = mkTmp('tsp-v12-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'develop-plan.md'), '# Plan\n- [ ] 1. fix script.js\n')
  fs.writeFileSync(path.join(proj, 'script.js'), 'const a = 1\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// READ_FILE: develop-plan.md',
      '// WRITE_FILE: script.js\nconst a = 2\n// END_WRITE_FILE\n' +
      '// EDIT_FILE: develop-plan.md\n<<<<<<< SEARCH\n- [ ] 1. fix script.js\n=======\n- [x] 1. fix script.js\n>>>>>>> REPLACE\n// END_EDIT_FILE',
      'V12_DONE',
    ], reqs)
    await sendChat(page, 'fix script.js and mark the plan item done')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    await waitForMarker(page, 'V12_DONE')
    assert.ok(!reqs.some((r) => r.includes('no verified file change')),
      'a verified completion mark was still warned')
  } finally { await app.close() }
})

// V-13 (v1.3.0 L5): a plan phase that just completed gates the next one -
// the user approves the transition, not the model. Approving lets the
// run continue; the model is told the transition was approved.
test('V-13 completed plan phase prompts for the transition', async () => {
  const tmp = mkTmp('tsp-v13-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'develop-plan.md'),
    '# Plan\n' +
    '- [ ] 1. setup\n' +
    '  - [ ] 1.1 sub task\n' +
    '- [ ] 2. build\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// READ_FILE: develop-plan.md',
      '// EDIT_FILE: develop-plan.md\n' +
      '<<<<<<< SEARCH\n- [ ] 1. setup\n  - [ ] 1.1 sub task\n=======\n' +
      '- [x] 1. setup\n  - [x] 1.1 sub task\n>>>>>>> REPLACE\n// END_EDIT_FILE\n' +
      '// LIST_FILES: .',
      'V13_DONE',
    ], reqs)
    await sendChat(page, 'finish phase 1 and continue')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    await page.waitForSelector('.process-approval', { timeout: 30000 })
    const body = await page.locator('.process-approval .process-question').innerText()
    assert.ok(body.includes('setup') && body.includes('build'),
      'phase question missing phase names:\n' + body)
    await page.click('.process-approval .approve-button')
    await waitForMarker(page, 'V13_DONE')
    assert.ok(reqs.some((r) => r.includes('approved proceeding to the next plan phase')),
      'model was not told the transition was approved')
  } finally { await app.close() }
})

// V-14 (v1.3.0 L5): the same file failing its edit three times in a row
// is a stuck loop the model cannot break - the user decides. Choosing
// "skip" bounces later writes to that path back to the model.
test('V-14 repeated failures ask the user; skip blocks the path', async () => {
  const tmp = mkTmp('tsp-v14-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const target = path.join(proj, 'f.js')
  fs.writeFileSync(target, 'alpha\nbeta\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const badEdit = '// EDIT_FILE: f.js\n<<<<<<< SEARCH\nNOPE_NOT_THERE\n=======\nx\n>>>>>>> REPLACE\n// END_EDIT_FILE'
    const reqs = []
    await mockModel(page, [
      badEdit,                  // failure 1
      badEdit,                  // failure 2 -> re-read gate arms
      '// READ_FILE: f.js',     // gate release (fail streak survives)
      badEdit,                  // failure 3 -> process prompt
      '// WRITE_FILE: f.js\nhacked\n// END_WRITE_FILE', // skipped, no dialog
      'V14_DONE',
      'スキップを承知しました。',
    ], reqs)
    await sendChat(page, 'edit f.js')
    await page.waitForSelector('.process-approval', { timeout: 60000 })
    // "この項目をスキップ" is the third option button.
    await page.click('.process-approval .approval-actions button >> nth=3')
    await waitForMarker(page, 'V14_DONE')
    assert.ok(reqs.some((r) => r.includes('chose to SKIP')),
      'model was not told the item was skipped')
    assert.ok(reqs.some((r) => r.includes('chose to skip this item')),
      'skipped path was not rejected')
    // The skipped write never reached the file-approval dialog.
    assert.strictEqual(await page.locator('.file-edit-approval').count(), 0,
      'skipped write reached the approval dialog')
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'alpha\nbeta\n',
      'skipped path was modified')
  } finally { await app.close() }
})

// V-15 (v1.3.0 real-run fix): the digest gives the model a compressed
// view of the plan file, not verbatim text - an EDIT to it without a
// fresh READ is near-guaranteed to miss its SEARCH (observed on a real
// gemma4 run). The plan file is therefore held behind the re-read gate
// from the start: the first edit attempt bounces with "read it first",
// a READ_FILE releases the gate, and the next edit applies.
test('V-15 plan file edit is held until READ_FILE', async () => {
  const tmp = mkTmp('tsp-v15-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const planPath = path.join(proj, 'develop-plan.md')
  fs.writeFileSync(planPath, '# Plan\n- [ ] 1. fix script.js\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const markDone =
      '// EDIT_FILE: develop-plan.md\n<<<<<<< SEARCH\n- [ ] 1. fix script.js\n=======\n- [x] 1. fix script.js\n>>>>>>> REPLACE\n// END_EDIT_FILE'
    const reqs = []
    await mockModel(page, [
      markDone,                          // held - never reaches approval
      '// READ_FILE: develop-plan.md',   // gate release
      markDone,                          // now reaches the dialog
      'V15_DONE',
    ], reqs)
    await sendChat(page, 'mark the plan item done')
    // First approval dialog belongs to the post-READ edit attempt.
    await page.waitForSelector('.file-edit-approval', { timeout: 60000 })
    assert.strictEqual(fs.readFileSync(planPath, 'utf8'),
      '# Plan\n- [ ] 1. fix script.js\n',
      'plan file changed before the re-read gate released')
    await page.click('.approve-button')
    await waitForMarker(page, 'V15_DONE')
    assert.ok(reqs.some((r) => r.includes('held -')),
      'held feedback was not sent to the model')
    assert.ok(fs.readFileSync(planPath, 'utf8').includes('- [x]'),
      'post-read edit did not apply')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('再読込が完了するまで保留'),
      'no held-row in step card:\n' + msgs)
  } finally { await app.close() }
})

// V-16 (v1.3.0 real-run fix): a plan file without checkbox items cannot
// be tracked - the digest says so and nudges the recommended format
// instead of silently injecting nothing.
test('V-16 checkbox-less plan injects a format hint', async () => {
  const tmp = mkTmp('tsp-v16-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  // Numbered lines parse as trackable items, so the untrackable case is
  // a purely-prose plan with no list items at all.
  fs.writeFileSync(path.join(proj, 'develop-plan.md'),
    '# Plan\nBuild the game as discussed in chat.\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, ['V16_DONE'], reqs)
    await sendChat(page, 'hello')
    await waitForMarker(page, 'V16_DONE')
    assert.ok(reqs[0].includes('[PLAN]'), `no plan section in request:\n${reqs[0]}`)
    // reqs are raw request bodies - " appears JSON-escaped as \".
    const body = reqs[0].replace(/\\"/g, '"')
    assert.ok(body.includes('no "- [ ]" checkbox items'),
      'untrackable-format hint missing from digest:\n' + body.slice(0, 400))
  } finally { await app.close() }
})

// V-17 (v1.3.0 real-run fix): an EDIT_FILE whose body contains no
// SEARCH/REPLACE blocks at all is a full-rewrite intent funneled into
// the wrong command - the feedback steers to WRITE_FILE immediately,
// not after the generic two-failure threshold.
test('V-17 SEARCH-less EDIT steers to WRITE_FILE at once', async () => {
  const tmp = mkTmp('tsp-v17-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'f.js'), 'const a = 1\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// EDIT_FILE: f.js\nconst a = 2\n// END_EDIT_FILE',  // no SEARCH blocks
      'V17_DONE',
    ], reqs)
    await sendChat(page, 'rewrite f.js')
    // SEARCH-less EDIT_FILE errors before approval - no dialog appears;
    // the failure feedback goes straight into the next request.
    await waitForMarker(page, 'V17_DONE')
    assert.ok(reqs.some((r) => r.includes('rewrite the WHOLE file')),
      'no immediate WRITE_FILE steer for a SEARCH-less EDIT_FILE')
  } finally { await app.close() }
})

// V-18 (v1.3.0 real-run fix): a WRITE_FILE truncated at the token limit
// parses as nothing - it never reached the file, but it IS a failed
// attempt on that path. Counting it toward the repeated-failure gate
// stops the "resend the same oversized block" loop (observed: the model
// re-emitted the identical ~300-line write twice despite the split
// guidance) by escalating to the user.
test('V-18 truncated writes count toward the failure gate', async () => {
  const tmp = mkTmp('tsp-v18-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const target = path.join(proj, 'f.js')
  fs.writeFileSync(target, 'const a = 1\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    // A dangling opener with no terminator - the shape a token-limit
    // cut actually leaves behind.
    const truncated = '// WRITE_FILE: f.js\nconst a = 2\nconst b = 3\n'
    const reqs = []
    await mockModel(page, [truncated, truncated, truncated, 'V18_DONE'], reqs)
    await sendChat(page, 'rewrite f.js')
    await page.waitForSelector('.process-approval', { timeout: 60000 })
    await page.click('.process-approval .approval-actions button >> nth=3')
    await waitForMarker(page, 'V18_DONE')
    assert.ok(reqs.some((r) => r.includes('chose to SKIP')),
      'model was not told the item was skipped')
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'const a = 1\n',
      'a truncated write reached the file')
  } finally { await app.close() }
})

// V-19 (v1.3.0 real-run fix): a model that applies verified changes but
// never flips the plan's checkboxes (observed: a whole run of applied
// edits with every "- [ ]" left untouched) gets a standing reminder
// inside the digest until the marks move.
test('V-19 digest reminds to mark verified items', async () => {
  const tmp = mkTmp('tsp-v19-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'develop-plan.md'), '# Plan\n- [ ] 1. change f.js\n')
  fs.writeFileSync(path.join(proj, 'f.js'), 'const a = 1\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// WRITE_FILE: f.js\nconst a = 2\n// END_WRITE_FILE',
      'V19_DONE',
    ], reqs)
    await sendChat(page, 'change f.js')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    await waitForMarker(page, 'V19_DONE')
    const body = reqs[1].replace(/\\"/g, '"')
    assert.ok(body.includes('mark the matching items "- [x]"'),
      'verified-change reminder missing from digest:\n' + body.slice(0, 400))
  } finally { await app.close() }
})

// V-20 (context exhaustion): a 'length' cut with prompt+reply already
// at the num_ctx ceiling cannot recover by continuing - the next
// prompt is strictly larger. The run must stop once and offer the
// num_ctx raise button instead of churning truncated replies.
test('V-20 length cut at a saturated window stops the run', async () => {
  const tmp = mkTmp('tsp-v20-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      // num_ctx is 8192 in the e2e profile: 7000 + 1500 >= 95%.
      { text: '// WRITE_FILE: f.js\nconst x = 1', input: 7000, output: 1500, doneReason: 'length' },
      'SHOULD_NOT_REACH',
    ], reqs)
    await sendChat(page, 'create f.js')
    await waitForMarker(page, 'コンテキストウィンドウが満杯')
    // Give a continuation (if any) a moment to fire - none may.
    await new Promise((r) => setTimeout(r, 3000))
    assert.strictEqual(reqs.length, 1,
      `run continued past context exhaustion (${reqs.length} calls)`)
    // The raise button offers the guide value (16384 for gemma4:e4b).
    assert.ok(
      await page.locator('.retry-code-mode-button', { hasText: '16384' }).count() >= 1,
      'no num_ctx raise button after exhaustion')
  } finally { await app.close() }
})

// V-21 (danger-zone warning): the prompt crossing ~80% of num_ctx is
// the last point where a normal reply still fits - warn once before
// the overflow notice ever gets a chance to fire.
test('V-21 prompt at 80% of num_ctx shows the nearly-full warning', async () => {
  const tmp = mkTmp('tsp-v21-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    // 6600 >= 80% of 8192 but below the limit - no overflow notice.
    await mockModel(page, [{ text: 'V21_DONE', input: 6600 }])
    await sendChat(page, 'hello')
    await waitForMarker(page, 'V21_DONE')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('コンテキストウィンドウが残り少なくなっています'),
      'no danger-zone warning:\n' + msgs)
    assert.ok(!msgs.includes('プロンプトがnum_ctxを超過'),
      'overflow notice fired below the limit:\n' + msgs)
  } finally { await app.close() }
})

// V-22 (proactive ctx guide): a known model running below its
// recommended num_ctx gets a one-time notice with the raise button at
// run start - the Settings guide alone is too easy to miss.
test('V-22 model below recommended num_ctx is nudged once per session', async () => {
  const tmp = mkTmp('tsp-v22-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    await mockModel(page, ['V22_DONE', 'V22_DONE2'])
    await sendChat(page, 'hello')
    await waitForMarker(page, 'V22_DONE')
    let msgs = await messagesText(page)
    assert.ok(msgs.includes('推奨: 16384'),
      'no proactive ctx guide:\n' + msgs)
    await sendChat(page, 'again')
    await waitForMarker(page, 'V22_DONE2')
    msgs = await messagesText(page)
    assert.strictEqual(msgs.split('コンテキストウィンドウを大きくすると安定します').length - 1, 1,
      'ctx guide repeated on the second send')
  } finally { await app.close() }
})

// V-23 (nested plan items gate): a just-checked sub-item ("- [ ] 4.1"
// under "- [ ] 4.") is a boundary too - otherwise a fine-grained WBS
// gets burned through in one run because the phase gate only sees
// top-level items. The digest also names the first open leaf as the
// current step so the rest of the list no longer reads as a work queue.
test('V-23 nested plan item completion gates the next sub-item', async () => {
  const tmp = mkTmp('tsp-v23-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'develop-plan.md'),
    '# Plan\n' +
    '- [x] 1. setup\n' +
    '- [ ] 4. big task\n' +
    '  - [ ] 4.1 sub one\n' +
    '  - [ ] 4.2 sub two\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// READ_FILE: develop-plan.md',
      '// EDIT_FILE: develop-plan.md\n' +
      '<<<<<<< SEARCH\n  - [ ] 4.1 sub one\n=======\n' +
      '  - [x] 4.1 sub one\n>>>>>>> REPLACE\n// END_EDIT_FILE\n' +
      '// LIST_FILES: .',
      'V23_DONE',
    ], reqs)
    await sendChat(page, 'finish 4.1 and continue')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    // The digest names the deepest first open item as the current step.
    assert.ok(reqs[0]?.includes('Current step: \\"4.1 sub one\\"'),
      'digest did not name the current step:\n' + reqs[0])
    await page.click('.approve-button')
    await page.waitForSelector('.process-approval', { timeout: 30000 })
    const body = await page.locator('.process-approval .process-question').innerText()
    assert.ok(body.includes('4.1 sub one') && body.includes('4.2 sub two'),
      'gate question missing sub-item names:\n' + body)
    await page.click('.process-approval .approve-button')
    await waitForMarker(page, 'V23_DONE')
  } finally { await app.close() }
})

// V-24 (checkbox + text edit in one): marking "- [x]" while ALSO
// rewriting the item's own trailing fields ("status: open" -> "done")
// changes the normalized text - plain text matching then never sees
// the flip and the sub-item gate silently never fires (observed on a
// real run where the WBS items carried progress fields). Match by the
// item's leading number instead.
test('V-24 sub-item gate survives a same-edit text change', async () => {
  const tmp = mkTmp('tsp-v24-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'develop-plan.md'),
    '# Plan\n' +
    '- [x] 1. setup\n' +
    '- [ ] 4. big task\n' +
    '  - [ ] 4.1 sub one (status: open)\n' +
    '  - [ ] 4.2 sub two (status: open)\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// READ_FILE: develop-plan.md',
      '// EDIT_FILE: develop-plan.md\n' +
      '<<<<<<< SEARCH\n  - [ ] 4.1 sub one (status: open)\n=======\n' +
      '  - [x] 4.1 sub one (status: done)\n>>>>>>> REPLACE\n// END_EDIT_FILE\n' +
      '// LIST_FILES: .',
      'V24_DONE',
    ], reqs)
    await sendChat(page, 'finish 4.1 and continue')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    await page.waitForSelector('.process-approval', { timeout: 30000 })
    const body = await page.locator('.process-approval .process-question').innerText()
    assert.ok(body.includes('4.1') && body.includes('4.2'),
      'gate question missing sub-item names:\n' + body)
    await page.click('.process-approval .approve-button')
    await waitForMarker(page, 'V24_DONE')
  } finally { await app.close() }
})

// V-25 (scoped deferral = boundary): "4.1だけ実装して" then the model
// applies the write and ends with a declarative "次に4.2を実装します" -
// the anti-stall continuation used to push the run straight past the
// user's boundary. With work applied, the announcement IS the stop.
test('V-25 scoped run stops at a declarative next-item ending', async () => {
  const tmp = mkTmp('tsp-v25-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '4.1の実装が完了しました。\n' +
      '// WRITE_FILE: f.js\nconsole.log("one")\n// END_WRITE_FILE\n' +
      '次に4.2を実装します。',
      'SHOULD_NOT_REACH',
    ], reqs)
    await sendChat(page, '4.1だけ実装して')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    // The boundary stop ends the run - no continuation request is sent.
    await waitForMarker(page, 'モデルの質問で停止')
    assert.strictEqual(reqs.length, 1,
      `a continuation request went out past the boundary:\n${reqs[1] ?? ''}`)
    assert.ok(fs.readFileSync(path.join(proj, 'f.js'), 'utf8').includes('console.log("one")'),
      'the applied write is missing on disk')
  } finally { await app.close() }
})

// V-26 ("か。" permission question): Japanese models close polite
// questions with 。 ("実装してもよろしいでしょうか。") - the boundary
// check only looked for ?/？ and let the run steamroll a real stop.
test('V-26 scoped run stops at a か。 question ending', async () => {
  const tmp = mkTmp('tsp-v26-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'f.js'), 'x\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '実装方針を確認します。\n// READ_FILE: f.js\nこの方針で実装を進めてもよろしいでしょうか。',
      'SHOULD_NOT_REACH',
    ], reqs)
    await sendChat(page, '4.1だけ実装して')
    await waitForMarker(page, 'モデルの質問で停止')
    assert.strictEqual(reqs.length, 1,
      `a continuation request went out past the boundary:\n${reqs[1] ?? ''}`)
  } finally { await app.close() }
})

// V-27 (v1.5.0 L16): a plan-maintenance instruction scopes the run's
// writes to the plan file - a WRITE to a code file is rejected with
// feedback before any approval dialog, while a write to the plan
// itself goes through normally.
test('V-27 plan-maintenance run blocks code writes, allows the plan', async () => {
  const tmp = mkTmp('tsp-v27-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const planPath = path.join(proj, 'plan.md')
  fs.writeFileSync(planPath, '# Plan\n- [ ] 1. build\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      '// WRITE_FILE: code.js\nconst x = 1\n// END_WRITE_FILE',  // scope-rejected
      '// READ_FILE: plan.md',                                  // re-read gate release
      '// WRITE_FILE: plan.md\n# Plan\n- [ ] 1. build\n- [ ] 2. test\n// END_WRITE_FILE',
      'V27_DONE',
    ], reqs)
    await sendChat(page, 'plan.md を整理して')
    // Only the plan write may reach the approval dialog.
    await page.waitForSelector('.file-edit-approval', { timeout: 60000 })
    const items = await page.locator('.edit-item .file-path').allInnerTexts()
    assert.deepStrictEqual(items.length, 1, `expected 1 approval item, got ${items.length}: ${items}`)
    assert.ok(items[0].endsWith('plan.md'), `non-plan file reached approval: ${items}`)
    await page.click('.approve-button')
    await waitForMarker(page, 'V27_DONE')
    assert.ok(reqs.some((r) => r.includes('limited to the plan file')),
      'scope feedback was not sent to the model')
    const msgs = await messagesText(page)
    assert.ok(msgs.includes('スコープ外'), 'no out-of-scope notice:\n' + msgs)
    assert.ok(!fs.existsSync(path.join(proj, 'code.js')),
      'code.js was written in a plan-scoped run')
    assert.ok(fs.readFileSync(planPath, 'utf8').includes('2. test'),
      'plan edit did not apply')
  } finally { await app.close() }
})

// V-28 (v1.5.0 L17): a correction instruction ("WBS番号が間違って
// いる") that ends without an applied plan edit warns that the promised
// fix never landed; a run that does edit the plan must not warn.
test('V-28 unapplied plan correction warns; applied edit does not', async () => {
  const tmp = mkTmp('tsp-v28-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const planPath = path.join(proj, 'plan.md')
  fs.writeFileSync(planPath, '# Plan\n- [ ] 3.1 wrong numbering\n- [ ] 3.2 next\n')
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  const warning = '指摘された修正が'
  try {
    await openProject(page, proj)
    const reqs = []
    await mockModel(page, [
      'V28_DONE',                                // no plan edit -> warn
      '// READ_FILE: plan.md',                   // re-read gate release
      '// EDIT_FILE: plan.md\n' +
        '<<<<<<< SEARCH\n- [ ] 3.2 next\n=======\n- [ ] 3.2 next\n- [ ] 3.3 added\n' +
        '>>>>>>> REPLACE\n// END_EDIT_FILE',      // plan edited -> no warn
      'V28B_DONE',
    ], reqs)
    await sendChat(page, 'WBS番号が間違っている')
    await waitForMarker(page, 'V28_DONE')
    let msgs = await messagesText(page)
    assert.ok(msgs.includes(warning),
      'no unapplied-correction warning:\n' + msgs)
    // Second turn with the same instruction: the model edits the plan.
    await sendChat(page, 'WBS番号が間違っている')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    await waitForMarker(page, 'V28B_DONE')
    msgs = await messagesText(page)
    assert.strictEqual(msgs.split(warning).length - 1, 1,
      'a run that applied the plan edit still warned:\n' + msgs)
    assert.ok(fs.readFileSync(planPath, 'utf8').includes('3.3 added'),
      'plan edit did not apply')
  } finally { await app.close() }
})

// V-29 (v1.5.0 L18): every run ends with a summary card naming the
// stop reason and the changed files - a folded agent-run card must
// not leave the run's outcome invisible.
test('V-29 run end emits a summary card with reason and changes', async () => {
  const tmp = mkTmp('tsp-v29-')
  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj)
  const { app, page } = await launchApp({ profileDir: mkTmp('tsp-prof-') })
  try {
    await openProject(page, proj)
    await mockModel(page, [
      '// WRITE_FILE: f.js\nconst x = 1\n// END_WRITE_FILE',
      'V29_DONE',
    ])
    await sendChat(page, 'create f.js')
    await page.waitForSelector('.file-edit-approval', { timeout: 30000 })
    await page.click('.approve-button')
    await waitForMarker(page, 'V29_DONE')
    const summary = page.locator('.chat-message.run-summary')
    assert.strictEqual(await summary.count(), 1, 'no run-summary card rendered')
    const text = await summary.innerText()
    assert.ok(text.includes('ラン結果'), 'summary missing title:\n' + text)
    assert.ok(text.includes('完了'), 'summary missing stop reason:\n' + text)
    assert.ok(text.includes('f.js'), 'summary missing changed file:\n' + text)
  } finally { await app.close() }
})

// ---------- runner ----------

async function main() {
  for (const f of [electronExe, viteBin, mainJs]) {
    if (!fs.existsSync(f)) throw new Error(`missing: ${f} (run npm install / build first)`)
  }

  // Reuse an existing dev server if one is already running.
  let vite = null
  if (!(await serverUp())) {
    console.log('starting vite dev server...')
    vite = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort'], {
      cwd: appDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    vite.stderr.on('data', (d) => process.stderr.write(`[vite] ${d}`))
    process.on('exit', () => vite && vite.kill())
  }
  await waitForServer()
  console.log(`dev server ready at ${BASE}\n`)

  // Optional name filter: node e2e/run.mjs G-2 D-1b
  const only = process.argv.slice(2)
  const selected = only.length ? tests.filter((t) => only.some((o) => t.name.startsWith(o))) : tests

  const results = []
  for (const { name, fn } of selected) {
    process.stdout.write(`  ${name}\n`)
    const t0 = Date.now()
    try {
      await fn()
      results.push({ name, ok: true })
      console.log(`     ✅ PASS (${((Date.now() - t0) / 1000).toFixed(1)}s)`)
    } catch (e) {
      results.push({ name, ok: false, error: e })
      console.log(`     ❌ FAIL (${((Date.now() - t0) / 1000).toFixed(1)}s)`)
      console.log(`     ${String(e && e.message ? e.message : e).split('\n').join('\n     ')}`)
      await dumpDiag()
    }
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} passed` +
    (failed.length ? ` - failed: ${failed.map((r) => r.name.split(' ')[0]).join(', ')}` : ''))

  if (vite) vite.kill()
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error('e2e runner failed:', e)
  process.exit(2)
})
