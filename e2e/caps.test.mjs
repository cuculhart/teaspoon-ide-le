// Unit tests for ollamaService.capabilities() - the per-model tiering
// that picks the prompt variant and history window (L19: "e<N>b" tags
// are effective-parameter counts, so gemma4:e4b is a small model even
// though the raw tag parses as 4B).
// Usage: node e2e/caps.test.mjs (bundles the TS via esbuild first).
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const out = path.join(mkdtempSync(path.join(tmpdir(), 'tsip-caps-')), 'ollamaService.mjs')

execFileSync('npx', ['esbuild', 'src/services/ollamaService.ts', '--bundle', '--format=esm', `--outfile=${out}`], {
  cwd: root, stdio: 'inherit', shell: true,
})

// The bundle pulls in configService, whose constructor reads
// localStorage at module-eval time - stub the browser bits before
// importing (capabilities() itself never touches them).
globalThis.localStorage ??= {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
}
globalThis.window ??= {}

const { ollamaService } = await import(pathToFileURL(out).href)

let pass = 0, fail = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name} ${detail}`) }
}

// gemma4:e4b -> effective params -> small tier: compact prompt +
// 8-message history window.
{
  const caps = ollamaService.capabilities('gemma4:e4b')
  check('gemma4:e4b is compact', caps.promptVariant === 'compact', JSON.stringify(caps))
  check('gemma4:e4b history window 8', caps.historyWindow === 8, JSON.stringify(caps))
}
{
  const caps = ollamaService.capabilities('gemma4:e2b')
  check('gemma4:e2b is compact', caps.promptVariant === 'compact', JSON.stringify(caps))
}
// A literal "4b" tag (no e prefix) stays full-tier: only e-notation
// gets the exemption - qwen-class 4B models are not swept in.
{
  const caps = ollamaService.capabilities('qwen3:4b')
  check('qwen3:4b stays full', caps.promptVariant === 'full' && caps.historyWindow === undefined, JSON.stringify(caps))
}
{
  const caps = ollamaService.capabilities('qwen3:1.7b')
  check('qwen3:1.7b is compact', caps.promptVariant === 'compact' && caps.historyWindow === 8, JSON.stringify(caps))
}
{
  const caps = ollamaService.capabilities('llama3.1:8b')
  check('llama3.1:8b stays full', caps.promptVariant === 'full', JSON.stringify(caps))
}
// No size marker at all -> full tier (the default the parser returns).
{
  const caps = ollamaService.capabilities('mistral:latest')
  check('no size marker stays full', caps.promptVariant === 'full' && caps.historyWindow === undefined, JSON.stringify(caps))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
