/**
 * The right-sidebar document body for molecular files.
 *
 * DSH's document preview hands us a `dsh-resource://file/session/<id>/<path>`
 * address. This adapter reads the bytes through its own Remote, then hands the
 * core bytes plus an explicit format. Mol*'s own UI supplies the controls; this
 * module owns only the viewer lifecycle, the projection follower, and capture
 * delivery.
 *
 * @module @gcszhn/mol4agent-deepseekharness/client/document
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { DocumentPreviewProps } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type { WorkspaceLocation } from '@deepseek-ai/dsh-api-workspace-files/types'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type { CommandResult, MolFormat, MolViewer, SessionImportResult } from '@gcszhn/mol4agent-core'
import { baseNameOf, formatOfFile, isGzipFile, isMolxFile } from '../formats.ts'
import type {
  MolInspectAnswer,
  MolPendingCapture,
  MolPendingModel,
  MolSceneSessionImport,
  MolSessionExportAnswer,
  MolSessionImportAnswer,
  MolSessionState,
  MolTmScoreAnswer,
} from '../state.ts'
import { structuresOfScene, type MolSceneState } from '../state.ts'
import { canonicalTabPath } from '../tab-path.ts'
import { sessionHostOf, sessionPathOf } from './address.ts'
import { captureVisible } from './capture.ts'
import { loadMolCore } from './core-loader.ts'
import { gunzipBytes } from './gzip.ts'
import { encodeSessionPayload } from './session.ts'
import { putCachedViewer, takeCachedViewer } from './viewer-cache.ts'

/** Services and copy injected by the plugin's slot registration. */
export interface MolBodyInjected {
  readonly readBytes: (location: WorkspaceLocation, signal: AbortSignal) => Promise<Uint8Array>
  readonly deliverCapture: (callId: string, png: Uint8Array, report: Record<string, unknown>) => Promise<void>
  readonly deliverAlignResult: (callId: string, payload: unknown) => Promise<void>
  readonly deliverModelResult: (callId: string, payload: unknown) => Promise<void>
  readonly deliverTmScore: (callId: string, answer: MolTmScoreAnswer) => Promise<void>
  readonly deliverInspect: (callId: string, answer: MolInspectAnswer) => Promise<void>
  readonly deliverSessionExport: (callId: string, answer: MolSessionExportAnswer) => Promise<void>
  readonly deliverSessionImport: (callId: string, answer: MolSessionImportAnswer) => Promise<void>
  readonly t: (key: string) => string
}

export type MolBodyProps = DocumentPreviewProps & MolBodyInjected

interface LatestState {
  readonly path: string
  readonly hostId: string | undefined
  readonly format: MolFormat | undefined
  readonly version: string | undefined
  readonly revision: number
  readonly signal: AbortSignal
  readonly content: DocumentPreviewProps['content']
  readonly resourceAddress: string
  readonly readBytes: MolBodyInjected['readBytes']
  readonly addResource: (address: string) => void
}

interface LoadedMark {
  revision: number
  version: string | undefined
  sceneKey: string | undefined
  applied: number
  structureIds: string[]
  /** Tool call whose `.molx` import already produced the current scene. */
  importCallId?: string
  /** Assembly the primary structure was loaded with. */
  assembly?: string
}

const EMPTY_MARK: LoadedMark = {
  revision: -1,
  version: undefined,
  sceneKey: undefined,
  applied: 0,
  structureIds: [],
}

const MAX_PREVIEW_BYTES = 64 * 1024 * 1024
/** Decompressed `.molx` transfer budget; mirrors the Host cap. */
const MAX_SESSION_BYTES = 64 * 1024 * 1024

export function MolBody(props: MolBodyProps): ReactNode {
  const { tab } = props.useTabInfo()
  const meta = props.useResource<'file'>(props.resourceAddress)
  const projection = props.useProjection('mol4agent') as MolSessionState | undefined
  // The resource address is the only path spelling DSH guarantees on every
  // platform; canonicalize it to the same `/` form the Host projection keys.
  const path = useMemo(() => canonicalTabPath(sessionPathOf(props.resourceAddress) ?? ''), [props.resourceAddress])
  const hostId = useMemo(() => sessionHostOf(props.resourceAddress), [props.resourceAddress])
  const format = useMemo(() => (path === '' ? undefined : formatOfFile(path)), [path])
  // `.molx` is a native Mol* session, not a structure format: the body imports
  // it through `viewer.importSession` instead of `viewer.load`.
  const sessionFile = useMemo(() => path !== '' && isMolxFile(path), [path])
  const version = meta.value?.version
  const revision = props.content.kind === 'renderer' ? props.content.revision : -1
  const cacheKey = `${String(props.sessionId)}:${String(tab.id)}:${path}`

  const hostRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<MolViewer | undefined>(undefined)
  const busy = useRef(false)
  const pendingReload = useRef(false)
  const loaded = useRef<LoadedMark>(EMPTY_MARK)
  const handledCaptures = useRef(new Set<string>())
  const handledAligns = useRef(new Set<string>())
  const alignResults = useRef(new Map<number, CommandResult>())
  const handledModels = useRef(new Set<string>())
  const modelResults = useRef(new Map<number, CommandResult>())
  const handledTmScores = useRef(new Set<string>())
  const handledInspections = useRef(new Set<string>())
  const handledExports = useRef(new Set<string>())
  const handledImports = useRef(new Set<string>())
  const applyFailures = useRef<string[]>([])
  const applyChain = useRef<Promise<void>>(Promise.resolve())
  // Latest projected scene, read by reload/sync without rebuilding callbacks.
  const tRef = useRef(props.t)
  tRef.current = props.t
  const theme = props.useTheme((snapshot: ThemeSnapshot) => snapshot.active.colorScheme)
  const themeRef = useRef(theme)
  themeRef.current = theme
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState<string>()
  const [readyTick, setReadyTick] = useState(0)

  // The mount effect needs the latest projection without re-creating the
  // viewer every time the projection object changes.
  const projectionRef = useRef(projection)
  projectionRef.current = projection

  const current = useRef<LatestState>({
    path,
    hostId,
    format,
    version,
    revision,
    signal: tab.signal,
    content: props.content,
    resourceAddress: props.resourceAddress,
    readBytes: props.readBytes,
    addResource: props.addResource,
  })
  current.current = {
    path,
    hostId,
    format,
    version,
    revision,
    signal: tab.signal,
    content: props.content,
    resourceAddress: props.resourceAddress,
    readBytes: props.readBytes,
    addResource: props.addResource,
  }

  const reload = useCallback(async (): Promise<void> => {
    const viewer = viewerRef.current
    const latest = current.current
    if (viewer === undefined) return
    if (latest.path === '' || (latest.format === undefined && !isMolxFile(latest.path))) {
      setError(tRef.current('unsupported'))
      setStatus('error')
      return
    }
    if (isMolxFile(latest.path)) {
      // Session files are restored by `importScene`, never loaded as a format.
      const scene = projectionRef.current?.tabs?.[latest.path]
      const session = scene?.sessionImport
      if (session !== undefined) await importScene(session)
      else if (scene === undefined) await importScene({ path: latest.path, callId: '' })
      return
    }
    if (latest.format === undefined) {
      setError(tRef.current('unsupported'))
      setStatus('error')
      return
    }
    if (busy.current) {
      pendingReload.current = true
      return
    }
    busy.current = true
    setStatus('loading')
    setError(undefined)
    try {
      const raw = await latest.readBytes({
        path: latest.path,
        ...(latest.hostId === undefined ? {} : { hostId: latest.hostId }),
      }, latest.signal)
      if (viewerRef.current !== viewer) return
      const bytes = isGzipFile(latest.path) ? await gunzipBytes(raw, MAX_PREVIEW_BYTES) : raw
      const scene = projectionRef.current?.tabs?.[latest.path]
      const assembly = scene?.structures?.[0]?.assembly
      await viewer.load(
        { data: bytes, format: latest.format, label: baseNameOf(latest.path) },
        {
          id: 'structure',
          ...(scene?.model === undefined ? {} : { model: scene.model }),
          ...(assembly === undefined ? {} : { assembly }),
        },
      )
      latest.addResource(latest.resourceAddress)
      if (latest.content.kind === 'renderer') latest.content.loaded(latest.version ?? 'unknown')
      loaded.current = {
        revision: latest.revision,
        version: latest.version,
        sceneKey: undefined,
        applied: 0,
        structureIds: ['structure'],
        ...(assembly === undefined ? {} : { assembly }),
      }
      handledAligns.current.clear()
      alignResults.current.clear()
      setStatus('ready')
      setReadyTick(tick => tick + 1)
    } catch (reason) {
      if (latest.content.kind === 'renderer') latest.content.failed()
      setError(reason instanceof Error ? reason.message : String(reason))
      setStatus('error')
    } finally {
      busy.current = false
      if (pendingReload.current) {
        pendingReload.current = false
        void reload()
      }
    }
  }, [])

  const syncStructures = useCallback(async (scene: MolSceneState): Promise<void> => {
    const viewer = viewerRef.current
    if (viewer === undefined) return
    const latest = current.current
    for (const structure of structuresOfScene(scene)) {
      if (loaded.current.structureIds.includes(structure.id)) continue
      const raw = await latest.readBytes({
        path: structure.path,
        ...(latest.hostId === undefined ? {} : { hostId: latest.hostId }),
      }, latest.signal)
      if (viewerRef.current !== viewer) return
      const bytes = isGzipFile(structure.path) ? await gunzipBytes(raw, MAX_PREVIEW_BYTES) : raw
      const entry = await viewer.addStructure(
        { data: bytes, format: structure.format, label: structure.label },
        {
          id: structure.id,
          ...(structure.assembly === undefined ? {} : { assembly: structure.assembly }),
        },
      )
      loaded.current.structureIds = [...loaded.current.structureIds, entry.id]
    }
  }, [])

  /**
   * Replace the viewer with a native `.molx` session and record its structures.
   *
   * The projection updates only after the tool result, so this can run before
   * the tab scene carries `sessionImport`. `importCallId` lets the later scene
   * update recognize the already-imported call and skip a second restore.
   */
  const importScene = useCallback(async (
    session: MolSceneSessionImport,
    sceneKey?: string,
  ): Promise<{ ok: true; result: SessionImportResult } | { ok: false; message: string }> => {
    const viewer = viewerRef.current
    if (viewer === undefined) return { ok: false, message: 'the viewer is not mounted' }
    const latest = current.current
    setStatus('loading')
    setError(undefined)
    try {
      const bytes = await latest.readBytes({
        path: session.path,
        ...(latest.hostId === undefined ? {} : { hostId: latest.hostId }),
      }, latest.signal)
      if (bytes.byteLength > MAX_SESSION_BYTES) {
        throw new Error(`the session file is too large (${bytes.byteLength} bytes; limit ${MAX_SESSION_BYTES})`)
      }
      if (viewerRef.current !== viewer) return { ok: false, message: 'the viewer was replaced' }
      const result = await viewer.importSession(bytes)
      if (viewerRef.current !== viewer) return { ok: false, message: 'the viewer was replaced' }
      loaded.current = {
        revision: latest.revision,
        version: latest.version,
        sceneKey,
        applied: 0,
        structureIds: result.structures.map(structure => structure.id),
        importCallId: session.callId,
      }
      if (latest.content.kind === 'renderer') latest.content.loaded(latest.version ?? 'unknown')
      handledAligns.current.clear()
      alignResults.current.clear()
      setStatus('ready')
      setReadyTick(tick => tick + 1)
      return { ok: true, result }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason)
      setError(message)
      setStatus('error')
      return { ok: false, message }
    }
  }, [])

  // One viewer per document tab. Recreating it on every render (or every
  // locale/inject identity) used to dispose a loaded viewer and leave the
  // current one empty, so this effect only depends on the tab identity.
  useEffect(() => {
    viewerRef.current?.setTheme(theme)
  }, [theme])

  useEffect(() => {
    const placeholder = hostRef.current
    if (placeholder === null) return
    if (path === '' || (format === undefined && !sessionFile)) {
      setError(tRef.current('unsupported'))
      setStatus('error')
      return
    }

    // A tab switch unmounts this body. Reattach the parked viewer instead of
    // rebuilding Mol* and re-reading the file, so camera/representations/UI
    // panel state survive the switch.
    const cached = takeCachedViewer(cacheKey)
    if (cached !== undefined) {
      placeholder.appendChild(cached.mount)
      viewerRef.current = cached.viewer
      loaded.current = { ...cached.mark, structureIds: [...(cached.mark.structureIds ?? ['structure'])] }
      cached.viewer.setTheme(themeRef.current)
      cached.viewer.resize()
      if (props.content.kind === 'renderer') props.content.loaded(cached.mark.version ?? 'unknown')
      setStatus('ready')
      setError(undefined)
      return () => {
        if (viewerRef.current !== cached.viewer) return
        viewerRef.current = undefined
        putCachedViewer(cacheKey, { viewer: cached.viewer, mount: cached.mount, mark: loaded.current })
      }
    }

    const mount = document.createElement('div')
    mount.style.cssText = 'position:absolute;inset:0;'
    placeholder.appendChild(mount)
    let cancelled = false
    let created: MolViewer | undefined
    loaded.current = EMPTY_MARK
    setStatus('loading')
    setError(undefined)
    void (async () => {
      try {
        const core = await loadMolCore()
        if (cancelled) return
        created = await core.createMolViewer({ container: mount, theme: themeRef.current })
        if (cancelled) {
          created.dispose()
          mount.remove()
          return
        }
        viewerRef.current = created
        const scene = projectionRef.current?.tabs?.[path]
        const sessionImport = scene?.sessionImport
        if (sessionImport !== undefined) {
          await importScene(sessionImport)
        } else if (isMolxFile(path)) {
          // Human file-tree preview: there is no agent projection entry yet.
          // Import directly so the `.molx` opens as a normal session tab.
          if (scene === undefined) await importScene({ path, callId: '' })
          // An agent `.molx` tab has a pending import; that effect restores it.
        } else {
          await reload()
        }
      } catch (reason) {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : String(reason))
          setStatus('error')
        }
      }
    })()
    return () => {
      cancelled = true
      const viewer = viewerRef.current
      if (viewerRef.current === created) viewerRef.current = undefined
      if (viewer !== undefined && viewer === created) {
        putCachedViewer(cacheKey, { viewer, mount, mark: loaded.current })
      } else {
        mount.remove()
      }
    }
  }, [cacheKey, path, format, sessionFile, reload, importScene])

  useEffect(() => {
    if (viewerRef.current === undefined) return
    // A `.molx` tab is read through `importSession`; its document revision does
    // not mean a structure file changed.
    if (isMolxFile(path)) return
    // A tab restored from a `.molx` session no longer follows the original
    // structure file: editing that file must not wipe the imported scene.
    if (projection?.tabs?.[path]?.sessionImport !== undefined) return
    if (loaded.current.revision === revision && loaded.current.version === version) return
    void reload()
  }, [revision, version, reload, projection, path])

  const scene = path === '' ? undefined : projection?.tabs?.[path]
  const pendingAligns = projection?.pendingAligns
  const pendingModels = projection?.pendingModels
  useEffect(() => {
    const viewer = viewerRef.current
    if (viewer === undefined || scene === null || scene === undefined) return
    if (scene.path !== path) return
    // A session-backed tab can mount before its original structure file is
    // read; the `.molx` import below is the actual load.
    if (loaded.current.revision === -1 && scene.sessionImport === undefined) return
    applyChain.current = applyChain.current
      .then(async () => {
        const alreadyImported = scene.sessionImport !== undefined
          && scene.sessionImport.callId === loaded.current.importCallId
        if (loaded.current.sceneKey !== scene.sceneKey) {
          const firstScene = loaded.current.sceneKey === undefined
          loaded.current.sceneKey = scene.sceneKey
          loaded.current.applied = 0
          applyFailures.current = []
          if (scene.sessionImport !== undefined && !alreadyImported) {
            // This tab was restored from a `.molx` session: Mol*'s native
            // import replaces the scene, so no structure file is loaded.
            if (!(await importScene(scene.sessionImport, scene.sceneKey)).ok) return
          } else if (!alreadyImported && !isMolxFile(scene.path)) {
            // A new scene is a fresh open: reload the bytes so old measurements,
            // selection components, and styles do not leak into the new scene.
            // The first scene after a viewer mount is already loaded, except
            // when the agent asked for an assembly the mount did not build.
            const requestedAssembly = scene.structures?.[0]?.assembly ?? 'first'
            const loadedAssembly = loaded.current.assembly ?? 'first'
            const assemblyChanged = requestedAssembly !== loadedAssembly
            if (!firstScene || assemblyChanged) {
              await reload()
              loaded.current.sceneKey = scene.sceneKey
              loaded.current.applied = 0
              handledAligns.current.clear()
              alignResults.current.clear()
            }
          }
        }
        if (loaded.current.importCallId !== undefined
          && scene.sessionImport?.callId !== loaded.current.importCallId) {
          // The browser restored the session for this call but the projection
          // has not replaced the old scene log yet; replaying it would overwrite
          // the imported styles, measurements, and camera.
          return
        }
        try {
          await syncStructures(scene)
        } catch (reason) {
          applyFailures.current.push(`add structure: ${reason instanceof Error ? reason.message : String(reason)}`)
          console.warn('[mol4agent] could not add a structure', reason)
        }
        for (let index = loaded.current.applied; index < scene.commands.length; index += 1) {
          const command = scene.commands[index]
          if (command === undefined) continue
          const result = await viewer.execute(command)
          if (!result.ok) {
            applyFailures.current.push(`${command.op}: ${result.message}`)
            console.warn('[mol4agent]', result.message)
          }
          // Cache the result: the pending request can reach this tab one render
          // after its command, and it must still get its metrics.
          if (command.op === 'align') alignResults.current.set(index, result)
          if (command.op === 'model') modelResults.current.set(index, result)
        }
        loaded.current.applied = scene.commands.length
        for (const request of Object.values(pendingAligns ?? {})) {
          if (request.path !== path || handledAligns.current.has(request.callId)) continue
          const result = alignResults.current.get(request.commandIndex)
          if (result === undefined) continue
          handledAligns.current.add(request.callId)
          const payload = result.ok && result.data !== undefined
            ? { ok: true, data: result.data }
            : {
              ok: false,
              error: result.ok ? 'the viewer returned no alignment metrics' : result.message,
            }
          try {
            await props.deliverAlignResult(request.callId, payload)
          } catch (reason) {
            applyFailures.current.push(`align result: ${reason instanceof Error ? reason.message : String(reason)}`)
            console.warn('[mol4agent] could not deliver alignment metrics', reason)
          }
        }
        for (const request of Object.values(pendingModels ?? {})) {
          if (request.path !== path || handledModels.current.has(request.callId)) continue
          const result = modelResults.current.get(request.commandIndex)
          if (result === undefined) continue
          handledModels.current.add(request.callId)
          const data = result.ok ? result.data as { model?: number; modelCount?: number } | undefined : undefined
          const payload = result.ok && typeof data?.model === 'number' && typeof data.modelCount === 'number'
            ? { ok: true, model: data.model, modelCount: data.modelCount }
            : { ok: false, error: result.ok ? 'the viewer returned no model information' : result.message }
          try {
            await props.deliverModelResult(request.callId, payload)
          } catch (reason) {
            applyFailures.current.push(`model result: ${reason instanceof Error ? reason.message : String(reason)}`)
            console.warn('[mol4agent] could not deliver model result', reason)
          }
        }
        const diagnostics = viewer.diagnostics?.()
        if (diagnostics !== undefined && diagnostics.representations === 0) {
          const fallback = await viewer.execute({ op: 'represent', style: { type: 'cartoon', color: 'chain-id' } })
          if (!fallback.ok) {
            applyFailures.current.push(`fallback represent: ${fallback.message}`)
            console.warn('[mol4agent] fallback representation failed', fallback.message)
          }
        }
      })
      .catch(reason => { console.warn('[mol4agent] scene apply failed', reason) })
  }, [scene, path, readyTick, reload, importScene, syncStructures, props.deliverAlignResult, props.deliverModelResult, pendingAligns, pendingModels])

  const pending = projection?.pending as Readonly<Record<string, MolPendingCapture>> | undefined
  useEffect(() => {
    const viewer = viewerRef.current
    if (viewer === undefined || status !== 'ready' || pending === undefined) return
    if (scene === null || scene === undefined || scene.path !== path) return
    for (const [callId, request] of Object.entries(pending)) {
      if (handledCaptures.current.has(callId)) continue
      if (request.path !== undefined && request.path !== path) continue
      handledCaptures.current.add(callId)
      void (async () => {
        try {
          await applyChain.current
          const capture = await captureVisible(viewer, {
            width: request.width,
            height: request.height,
            transparent: request.transparent,
          })
          const report: Record<string, unknown> = {
            status,
            error: error ?? null,
            path,
            scenePath: scene.path,
            applied: loaded.current.applied,
            commands: scene.commands.length,
            visibleContent: capture.visible,
            ...(applyFailures.current.length === 0 ? {} : { applyErrors: [...applyFailures.current] }),
            ...(viewer.diagnostics?.() ?? {}),
          }
          await props.deliverCapture(callId, capture.png, report)
        } catch (reason) {
          console.warn('[mol4agent] screenshot failed', reason)
        }
      })()
    }
  }, [pending, scene, status, path, error, props.deliverCapture])

  const pendingTmScores = projection?.pendingTmScores
  useEffect(() => {
    const viewer = viewerRef.current
    if (viewer === undefined || status !== 'ready' || pendingTmScores === undefined) return
    if (scene === null || scene === undefined || scene.path !== path) return
    for (const [callId, request] of Object.entries(pendingTmScores)) {
      if (request.path !== path || handledTmScores.current.has(callId)) continue
      handledTmScores.current.add(callId)
      void (async () => {
        await applyChain.current
        let answer: MolTmScoreAnswer
        try {
          answer = { ok: true, result: viewer.tmScore({ reference: request.reference, target: request.target }) }
        } catch (reason) {
          answer = { ok: false, message: reason instanceof Error ? reason.message : String(reason) }
        }
        await props.deliverTmScore(callId, answer)
      })().catch(reason => { console.warn('[mol4agent] TM-score delivery failed', reason) })
    }
  }, [pendingTmScores, scene, status, path, props.deliverTmScore])

  const inspecting = projection?.inspecting
  useEffect(() => {
    const viewer = viewerRef.current
    if (viewer === undefined || status !== 'ready' || inspecting === undefined) return
    if (scene === null || scene === undefined || scene.path !== path) return
    for (const [callId, request] of Object.entries(inspecting)) {
      if (handledInspections.current.has(callId)) continue
      if (request.path !== undefined && request.path !== path) continue
      handledInspections.current.add(callId)
      void (async () => {
        // Answer from the scene the surface would show, not a half-applied one.
        await applyChain.current
        const answer: MolInspectAnswer = (() => {
          try {
            const result = viewer.inspect({
              ...(request.target === undefined ? {} : { target: request.target }),
              ...(request.detail === undefined ? {} : { detail: request.detail }),
              ...(request.limit === undefined ? {} : { limit: request.limit }),
            })
            return { ok: true, result }
          } catch (reason) {
            return { ok: false, message: reason instanceof Error ? reason.message : String(reason) }
          }
        })()
        await props.deliverInspect(callId, answer)
      })().catch(reason => { console.warn('[mol4agent] inspection delivery failed', reason) })
    }
  }, [inspecting, scene, status, path, props.deliverInspect])

  const pendingExports = projection?.pendingExports
  useEffect(() => {
    const viewer = viewerRef.current
    if (viewer === undefined || status !== 'ready' || pendingExports === undefined) return
    if (scene === null || scene === undefined || scene.path !== path) return
    for (const [callId, request] of Object.entries(pendingExports)) {
      if (request.path !== path || handledExports.current.has(callId)) continue
      handledExports.current.add(callId)
      void (async () => {
        try {
          await applyChain.current
          const bytes = await viewer.exportSession()
          if (bytes.byteLength > MAX_SESSION_BYTES) {
            throw new Error(`the session is too large to transfer (${bytes.byteLength} bytes; limit ${MAX_SESSION_BYTES})`)
          }
          const encoded = await encodeSessionPayload(bytes)
          await props.deliverSessionExport(callId, { ok: true, data: encoded, size: bytes.byteLength })
        } catch (reason) {
          const message = reason instanceof Error ? reason.message : String(reason)
          try {
            await props.deliverSessionExport(callId, { ok: false, message })
          } catch (delivery) {
            console.warn('[mol4agent] could not report the session export failure', delivery)
          }
        }
      })()
    }
  }, [pendingExports, scene, status, path, props.deliverSessionExport])

  const pendingImports = projection?.pendingImports
  useEffect(() => {
    const viewer = viewerRef.current
    // An import may be the first thing a tab does (the original file can even
    // be unavailable), so it must not wait for the initial structure load.
    if (viewer === undefined || pendingImports === undefined) return
    if (scene === null || scene === undefined || scene.path !== path) return
    for (const [callId, request] of Object.entries(pendingImports)) {
      if (request.path !== path || handledImports.current.has(callId)) continue
      handledImports.current.add(callId)
      void (async () => {
        await applyChain.current
        const outcome = await importScene({ path: request.sourcePath, callId })
        if (!outcome.ok) {
          try {
            await props.deliverSessionImport(callId, { ok: false, message: outcome.message })
          } catch (delivery) {
            console.warn('[mol4agent] could not report the session import failure', delivery)
          }
          return
        }
        const structures = outcome.result.structures.map(structure => ({
          id: structure.id,
          path: request.sourcePath,
          label: structure.label ?? baseNameOf(request.sourcePath),
          format: structure.format,
        }))
        try {
          await props.deliverSessionImport(callId, {
            ok: true,
            version: outcome.result.version,
            size: outcome.result.size,
            structures,
          })
        } catch (reason) {
          // The projection never learns about this import, so put the original
          // tab scene back instead of leaving the viewer and log disagreeing.
          console.warn('[mol4agent] session import delivery failed; reloading the tab', reason)
          await reload()
        }
      })().catch(reason => { console.warn('[mol4agent] session import failed', reason) })
    }
  }, [pendingImports, scene, status, path, importScene, props.deliverSessionImport, reload])

  return (
    <div style={rootStyle}>
      <div ref={hostRef} style={canvasStyle} />
      {status === 'error' && (
        <div style={overlayStyle}>
          <p style={overlayTitle}>{props.t('failed')}</p>
          {error !== undefined && <p style={errorText}>{error}</p>}
          <button type="button" style={retryButton} onClick={() => {
            const session = projectionRef.current?.tabs?.[path]?.sessionImport
            if (session !== undefined) void importScene(session)
            else if (isMolxFile(path)) void importScene({ path, callId: '' })
            else void reload()
          }}>
            {props.t('retry')}
          </button>
        </div>
      )}
    </div>
  )
}

const rootStyle: CSSProperties = {
  position: 'relative',
  flex: '1 1 auto',
  minWidth: 0,
  minHeight: 0,
  height: '100%',
  overflow: 'hidden',
  background: 'var(--dsw-alias-bg-document-preview, transparent)',
}

const canvasStyle: CSSProperties = {
  position: 'absolute',
  inset: 0,
}

const overlayStyle: CSSProperties = {
  position: 'absolute',
  inset: 0,
  zIndex: 1,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  padding: 24,
  textAlign: 'center',
  color: 'var(--dsw-alias-label-secondary, inherit)',
  background: 'var(--dsw-alias-bg-document-preview, transparent)',
}

const overlayTitle: CSSProperties = { margin: 0, fontSize: 13 }
const errorText: CSSProperties = { margin: 0, fontSize: 12, opacity: 0.8, wordBreak: 'break-word' }
const retryButton: CSSProperties = { padding: '4px 12px', borderRadius: 6, cursor: 'pointer' }
