/**
 * stdio MCP server for the ChatGPT/Codex plugin.
 *
 * stdout is the MCP wire; diagnostics go to stderr. The viewer HTML is read
 * from `lib/viewer.html`, next to the bundled `lib/server.js`.
 *
 * @module @gcszhn/mol4agent-chatgpt/server
 */
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { AlignHub } from './align.ts'
import { CaptureHub } from './capture.ts'
import { InspectHub, TmScoreHub } from './inspect.ts'
import { MOL_INSTRUCTIONS } from './instructions.ts'
import { ModelHub } from './model.ts'
import { SceneStore } from './scene.ts'
import { SessionExportHub, SessionImportHub } from './session.ts'
import { registerMolTools } from './tools.ts'

export const VERSION = '0.5.1'

/** Build a fully configured server. Exported for protocol-level tests. */
export async function createServer(options?: {
  readonly viewerHtml?: string
  readonly captureTimeoutMs?: number
  readonly inspectTimeoutMs?: number
  readonly alignTimeoutMs?: number
  readonly modelTimeoutMs?: number
  readonly tmScoreTimeoutMs?: number
  readonly sessionTimeoutMs?: number
  readonly maxFileBytes?: number
  readonly fetchTimeoutMs?: number
  readonly fetchImpl?: typeof fetch
}): Promise<McpServer> {
  const viewerHtml = options?.viewerHtml ?? await readViewerHtml()
  const server = new McpServer(
    { name: 'mol4agent', version: VERSION },
    { instructions: MOL_INSTRUCTIONS },
  )

  registerMolTools(server, {
    store: new SceneStore(),
    captures: new CaptureHub(),
    inspects: new InspectHub(),
    tmscores: new TmScoreHub(),
    aligns: new AlignHub(),
    models: new ModelHub(),
    sessions: new SessionExportHub(),
    sessionImports: new SessionImportHub(),
    viewerHtml,
    maxFileBytes: options?.maxFileBytes ?? 64 * 1024 * 1024,
    fetchTimeoutMs: options?.fetchTimeoutMs ?? readPositiveInt('MOL4AGENT_FETCH_TIMEOUT_MS', 30_000),
    captureTimeoutMs: options?.captureTimeoutMs ?? readPositiveInt('MOL4AGENT_CAPTURE_TIMEOUT_MS', 45_000),
    inspectTimeoutMs: options?.inspectTimeoutMs ?? readPositiveInt('MOL4AGENT_INSPECT_TIMEOUT_MS', 30_000),
    alignTimeoutMs: options?.alignTimeoutMs ?? readPositiveInt('MOL4AGENT_ALIGN_TIMEOUT_MS', 60_000),
    modelTimeoutMs: options?.modelTimeoutMs ?? readPositiveInt('MOL4AGENT_MODEL_TIMEOUT_MS', 15_000),
    tmScoreTimeoutMs: options?.tmScoreTimeoutMs ?? readPositiveInt('MOL4AGENT_TMSCORE_TIMEOUT_MS', 30_000),
    sessionTimeoutMs: options?.sessionTimeoutMs ?? readPositiveInt('MOL4AGENT_SESSION_TIMEOUT_MS', 45_000),
    captureWidth: readPositiveInt('MOL4AGENT_CAPTURE_WIDTH', 1024),
    captureHeight: readPositiveInt('MOL4AGENT_CAPTURE_HEIGHT', 768),
    ...(options?.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  })
  return server
}

/** Start the stdio transport. */
export async function main(): Promise<void> {
  const server = await createServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)
  process.stderr.write(`[mol4agent] MCP server ${VERSION} ready\n`)

  const shutdown = (): void => {
    void server.close().finally(() => { process.exit(0) })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

async function readViewerHtml(): Promise<string> {
  try {
    return await readFile(new URL('./viewer.html', import.meta.url), 'utf8')
  } catch {
    return '<!doctype html><meta charset="utf-8"><title>mol4agent</title>'
      + '<body style="font:14px system-ui;padding:24px">'
      + 'The mol4agent viewer build is missing. Run <code>pnpm --filter @gcszhn/mol4agent-chatgpt build</code>.'
      + '</body>'
  }
}

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (raw === undefined || raw === '') return fallback
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

const entry = process.argv[1]
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main().catch(reason => {
    process.stderr.write(`[mol4agent] failed to start: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}\n`)
    process.exit(1)
  })
}
