import { useRef, useState, useCallback, useEffect } from 'react'
import { UrlBar } from './components/UrlBar'
import { Player, PlayerHandle } from './components/Player'
import { Controls } from './components/Controls'
import { ClipList } from './components/ClipList'
import { SettingsModal } from './components/SettingsModal'
import { useFFmpeg } from './hooks/useFFmpeg'
import { clipVideo, ExportProgress } from './lib/clipExporter'
import { coversRange } from './lib/m3u8Parser'
import { formatTimeForFilename } from './lib/formatTime'
import { loadFeedbackWidget, openFeedback, setFeedbackMeta } from './lib/feedback'
import { Clip } from './lib/types'

declare const __APP_VERSION__: string

declare function gtag(...args: unknown[]): void
const track = (event: string, params: Record<string, unknown>) => {
  if (typeof gtag !== 'undefined') gtag('event', event, params)
}

// True only inside the LiveCut Electron desktop shell (see `electron/`), which
// defeats CORS/403 at the network layer. Undefined -> false in a plain browser.
const isDesktop = !!window.livecut?.isDesktop

// Matches the CORS/403 error strings produced in `handleLoad` below and in
// `Player.tsx` ("... (CORS) ..." / "... (403) ..."). Used to decide whether to
// surface the "get the desktop app" call-to-action.
const isCorsLikeError = (msg: string | null): boolean =>
  !!msg && (msg.includes('CORS') || msg.includes('(403)'))

// crypto.randomUUID needs Safari 15.4+ / a secure context. Fall back so "Add
// clip" never silently throws on older browsers — clip ids only need to be
// unique within the session, not cryptographic.
const makeClipId = (): string => {
  const c = typeof crypto !== 'undefined' ? crypto : undefined
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return `clip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

// The current desktop shell release. A hard link — bump this whenever a new
// `desktop-v*` release is published (see electron/README.md), and update the
// matching per-platform download links in README.md.
const DESKTOP_RELEASE_TAG = 'desktop-v1.0.3'
const DESKTOP_RELEASE_URL =
  `https://github.com/chrissabato/livecut/releases/tag/${DESKTOP_RELEASE_TAG}`

export default function App() {
  const [streamUrl, setStreamUrl] = useState('')
  const [urlInput, setUrlInput] = useState('')
  const [pendingMarks, setPendingMarks] = useState<{ in: number | null; out: number | null }>({ in: null, out: null })
  const [pendingName, setPendingName] = useState('')
  const [clips, setClips] = useState<Clip[]>([])
  const [exportingId, setExportingId] = useState<string | null>(null)
  const [streamError, setStreamError] = useState<string | null>(null)
  const [usingProxy, setUsingProxy] = useState(false)
  // Raw per-browser override only — empty unless the user has explicitly set one.
  const [proxyOverride, setProxyOverride] = useState<string>(
    () => localStorage.getItem('livecut-proxy') ?? ''
  )
  // On desktop the shell fixes CORS itself, so ignore the baked-in build proxy —
  // but still honor an explicit per-browser override set via the gear.
  const proxyUrl = isDesktop
    ? proxyOverride
    : proxyOverride || (import.meta.env.VITE_PROXY_URL ?? '')
  const [showSettings, setShowSettings] = useState(false)
  const [feedbackReady, setFeedbackReady] = useState(false)

  // Latest state for feedback submissions; read by the widget at submit time.
  const feedbackContext = useRef<Record<string, unknown>>({})
  feedbackContext.current = {
    client: isDesktop ? 'desktop' : 'web',
    desktop_version: window.livecut?.version || undefined,
    desktop_platform: window.livecut?.platform,
    stream_url: streamUrl || undefined,
    via_proxy: usingProxy,
    stream_error: streamError || undefined,
    clip_count: clips.length,
  }

  useEffect(() => {
    setFeedbackMeta(() => feedbackContext.current)
    loadFeedbackWidget(__APP_VERSION__)
      .then(() => setFeedbackReady(true))
      .catch((err) => console.warn('[LiveCut] Feedback unavailable:', err))
  }, [])

  useEffect(() => {
    if (proxyOverride) {
      console.log(`[LiveCut] Proxy URL: ${proxyOverride} (source: localStorage override)`)
    } else if (isDesktop) {
      console.log('[LiveCut] Proxy URL: none — desktop shell handles CORS at the network layer')
    } else if (import.meta.env.VITE_PROXY_URL) {
      console.log(`[LiveCut] Proxy URL: ${import.meta.env.VITE_PROXY_URL} (source: VITE_PROXY_URL build var)`)
    } else {
      console.log('[LiveCut] Proxy URL: none configured')
    }
  }, [proxyOverride])

  const handleSaveProxyUrl = useCallback((url: string) => {
    setProxyOverride(url)
    if (url) {
      localStorage.setItem('livecut-proxy', url)
    } else {
      localStorage.removeItem('livecut-proxy')
    }
  }, [])

  const applyProxy = useCallback((url: string) => {
    const p = proxyUrl.trim().replace(/\/$/, '')
    return p ? `${p}?url=${encodeURIComponent(url)}` : url
  }, [proxyUrl])


  const playerRef = useRef<PlayerHandle>(null)
  const { ffmpegRef, loading: ffmpegLoading, load: loadFFmpeg } = useFFmpeg()

  // Keyboard shortcuts: I = mark in, O = mark out
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // composedPath()[0] sees through Shadow DOM (the feedback widget), where
      // e.target is retargeted to the widget's host element.
      const el = e.composedPath()[0]
      const typing =
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLElement && el.isContentEditable)
      if (!streamUrl || typing) return
      if (e.key === 'i' || e.key === 'I') handleMarkIn()
      if (e.key === 'o' || e.key === 'O') handleMarkOut()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const handleLoad = useCallback(async (url: string) => {
    setStreamError(null)
    setUsingProxy(false)
    setPendingMarks({ in: null, out: null })
    setPendingName('')
    setClips([])
    setExportingId(null)

    // Try direct first; fall back to proxy only if it fails
    let finalUrl = url
    let directFailed = false

    try {
      const res = await fetch(url)
      if (!res.ok) directFailed = true
    } catch {
      directFailed = true
    }

    if (directFailed) {
      console.log(`[LiveCut] Direct fetch failed for ${url}, falling back to proxy`)
      const proxy = proxyUrl.trim()
      if (proxy) {
        finalUrl = applyProxy(url)
        console.log(`[LiveCut] Using proxy: ${proxy} -> ${finalUrl}`)
        // Verify proxy also works
        try {
          const res = await fetch(finalUrl)
          if (!res.ok) {
            console.log(`[LiveCut] Proxy fetch failed (${res.status}): ${finalUrl}`)
            setStreamError(`Failed to fetch playlist (${res.status}) — even via proxy.`)
          } else {
            console.log(`[LiveCut] Proxy fetch succeeded: ${finalUrl}`)
            setUsingProxy(true)
          }
        } catch (err) {
          console.log(`[LiveCut] Proxy unreachable: ${finalUrl}`, err)
          setStreamError('Failed to fetch playlist — proxy unreachable.')
        }
      } else {
        console.log('[LiveCut] No proxy configured, cannot fall back')
        setStreamError(
          'Failed to fetch playlist (CORS). ' +
          'The stream URL must allow cross-origin access, or set a proxy URL below.'
        )
      }
    }

    setStreamUrl(finalUrl)
    track('stream_loaded', { stream_url: url, via_proxy: finalUrl !== url })

    // Keep ?url= in sync so the address bar is a shareable link to this stream
    // and a refresh reloads what's on screen rather than a stale ?url=.
    const pageUrl = new URL(window.location.href)
    pageUrl.searchParams.set('url', url)
    window.history.replaceState(null, '', pageUrl)
  }, [applyProxy, proxyUrl])

  // Auto-load a stream passed as ?url=<m3u8> (e.g. a shared link). Ref guard
  // so React StrictMode's double-invoked effect doesn't load it twice.
  const autoLoaded = useRef(false)
  useEffect(() => {
    if (autoLoaded.current) return
    autoLoaded.current = true
    const param = new URLSearchParams(window.location.search).get('url')?.trim()
    if (!param) return
    try {
      const { protocol } = new URL(param)
      if (protocol !== 'http:' && protocol !== 'https:') return
    } catch {
      return // not an absolute URL — ignore
    }
    setUrlInput(param)
    handleLoad(param)
  }, [handleLoad])

  const handleMarkIn = useCallback(() => {
    const t = playerRef.current?.getCurrentTime() ?? 0
    setPendingMarks((m) => ({ ...m, in: t }))
  }, [])

  const handleMarkOut = useCallback(() => {
    const t = playerRef.current?.getCurrentTime() ?? 0
    setPendingMarks((m) => ({ ...m, out: t }))
  }, [])

  const handleSeekTo = useCallback((time: number) => {
    playerRef.current?.seekTo(time)
  }, [])

  const handlePause = useCallback(() => {
    playerRef.current?.pause()
  }, [])

  const handlePreview = useCallback(() => {
    if (pendingMarks.in !== null && pendingMarks.out !== null) {
      playerRef.current?.playSegment(pendingMarks.in, pendingMarks.out)
    }
  }, [pendingMarks.in, pendingMarks.out])

  const handleQuickClip = useCallback((seconds: number) => {
    const t = playerRef.current?.getCurrentTime() ?? 0
    setPendingMarks({ in: Math.max(0, t - seconds), out: t })
  }, [])

  const handleLive = useCallback(() => {
    playerRef.current?.seekToLiveEdge()
  }, [])

  const handleAdjustIn = useCallback((delta: number) => {
    setPendingMarks((m) => ({ ...m, in: Math.max(0, (m.in ?? 0) + delta) }))
  }, [])

  const handleAdjustOut = useCallback((delta: number) => {
    setPendingMarks((m) => ({ ...m, out: Math.max(0, (m.out ?? 0) + delta) }))
  }, [])

  const MAX_CLIP_DURATION = 240 // 4 minutes

  const pendingDuration =
    pendingMarks.in !== null && pendingMarks.out !== null
      ? pendingMarks.out - pendingMarks.in
      : 0

  const canAddClip =
    pendingMarks.in !== null &&
    pendingMarks.out !== null &&
    pendingMarks.out > pendingMarks.in &&
    pendingDuration <= MAX_CLIP_DURATION

  const handleAddClip = useCallback(() => {
    if (!canAddClip || pendingMarks.in === null || pendingMarks.out === null) return
    const newClip: Clip = {
      id: makeClipId(),
      name: pendingName.trim() || `Clip ${clips.length + 1}`,
      in: pendingMarks.in,
      out: pendingMarks.out,
      exportStatus: 'idle',
      exportProgress: 0,
      exportError: null,
    }
    setClips((prev) => [...prev, newClip])
    setPendingMarks({ in: null, out: null })
    setPendingName('')
    track('clip_added', { duration_seconds: Math.round(pendingMarks.out! - pendingMarks.in!) })
  }, [canAddClip, pendingMarks, pendingName, clips.length])

  const handleDeleteClip = useCallback((id: string) => {
    setClips((prev) => prev.filter((c) => c.id !== id))
  }, [])

  const handleRenameClip = useCallback((id: string, name: string) => {
    setClips((prev) => prev.map((c) => (c.id === id ? { ...c, name } : c)))
  }, [])

  const handleExportClip = useCallback(async (id: string) => {
    const clip = clips.find((c) => c.id === id)
    if (!clip || exportingId) return

    const updateClip = (patch: Partial<Clip>) =>
      setClips((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)))

    let currentFfmpeg = ffmpegRef.current
    if (!currentFfmpeg) {
      updateClip({ exportStatus: 'loading-ffmpeg', exportProgress: 0, exportError: null })
      try {
        currentFfmpeg = await loadFFmpeg()
      } catch (err) {
        updateClip({ exportStatus: 'error', exportError: err instanceof Error ? err.message : String(err) })
        return
      }
    }

    setExportingId(id)
    updateClip({ exportStatus: 'exporting', exportProgress: 0, exportError: null })

    try {
      const onProgress = (p: ExportProgress) =>
        updateClip({ exportProgress: p.percent })

      // Prefer HLS.js's already-loaded fragments (carries captured segment bytes
      // and avoids re-fetching possibly expired URLs), but only if its retained
      // window still covers the marked range — otherwise re-parse the playlist.
      const fragments = playerRef.current?.getFragments()
      const fragmentsCover =
        !!fragments &&
        coversRange(fragments.video, clip.in, clip.out) &&
        (!fragments.audio || coversRange(fragments.audio, clip.in, clip.out))
      const source = fragmentsCover ? fragments! : streamUrl
      const blob = await clipVideo(source, clip.in, clip.out, currentFfmpeg, onProgress)

      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${clip.name.replace(/[^a-z0-9_\-]/gi, '_')}_${formatTimeForFilename(clip.in)}.mp4`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 60_000)

      updateClip({ exportStatus: 'done', exportProgress: 100 })
      track('clip_exported', {
        stream_url: urlInput,
        duration_seconds: Math.round(clip.out - clip.in),
        via_proxy: usingProxy,
      })
    } catch (err) {
      updateClip({ exportStatus: 'error', exportError: err instanceof Error ? err.message : String(err) })
    } finally {
      setExportingId(null)
    }
  }, [clips, exportingId, ffmpegRef, loadFFmpeg, streamUrl])

  const isPlayerVisible = !!streamUrl

  return (
    <div className="app">
      <header className="app-header">
        <h1 className="app-title">LiveCut</h1>
        <span className="app-subtitle">HLS stream clipper</span>
        {!isDesktop && (
          <a
            className="desktop-link"
            href={DESKTOP_RELEASE_URL}
            target="_blank"
            rel="noopener noreferrer"
            title="Desktop app — plays streams that browsers block (CORS / 403)"
          >
            ↓ Desktop app
          </a>
        )}
        <span className="app-version">v{__APP_VERSION__}</span>
        {isDesktop && window.livecut?.version && (
          <span className="desktop-badge">desktop {window.livecut.version}</span>
        )}
        {usingProxy && <span className="proxy-badge">via proxy</span>}
        {feedbackReady && (
          <button
            type="button"
            className="feedback-trigger"
            onClick={openFeedback}
            title="Report a bug or request a feature"
          >
            Feedback
          </button>
        )}
        <button
          type="button"
          className="settings-trigger"
          onClick={() => setShowSettings(true)}
          title="Advanced settings"
          aria-label="Advanced settings"
        >
          ⚙
        </button>
      </header>

      {showSettings && (
        <SettingsModal
          proxyUrl={proxyOverride}
          onSave={handleSaveProxyUrl}
          onClose={() => setShowSettings(false)}
        />
      )}

      <main className="app-main">
        {/* ── Left: video ── */}
        <div className="video-column">
          {isPlayerVisible ? (
            <Player ref={playerRef} src={streamUrl} onError={setStreamError} />
          ) : (
            <div className="empty-state">
              <div className="empty-icon">▶</div>
              <p>Paste an .m3u8 URL to get started</p>
              <p className="empty-hint">
                Try:{' '}
                <code
                  className="sample-url"
                  onClick={() => setUrlInput('https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8')}
                  title="Click to use this URL"
                >
                  https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8
                </code>
              </p>
            </div>
          )}
          {streamError && (
            <div className="stream-error-overlay">
              <div className="stream-error-box">
                {streamError}
                {!isDesktop && isCorsLikeError(streamError) && (
                  <a
                    className="desktop-cta"
                    href={DESKTOP_RELEASE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Streams that block CORS work in the LiveCut desktop app — download it here
                  </a>
                )}
                <button className="stream-error-dismiss" onClick={() => setStreamError(null)}>×</button>
              </div>
            </div>
          )}
        </div>

        {/* ── Right: sidebar ── */}
        <aside className="sidebar">
          <UrlBar onLoad={handleLoad} loading={false} value={urlInput} onChange={setUrlInput} />


          {isPlayerVisible && (
            <>
              <Controls
                marks={pendingMarks}
                onMarkIn={handleMarkIn}
                onMarkOut={handleMarkOut}
                onClearIn={() => setPendingMarks((m) => ({ ...m, in: null }))}
                onClearOut={() => setPendingMarks((m) => ({ ...m, out: null }))}
                onSeekTo={handleSeekTo}
                onPause={handlePause}
                onQuickClip={handleQuickClip}
                onLive={handleLive}
                onPreview={handlePreview}
                onAdjustIn={handleAdjustIn}
                onAdjustOut={handleAdjustOut}
                maxDuration={MAX_CLIP_DURATION}
                clipName={pendingName}
                onClipNameChange={setPendingName}
                onAddClip={handleAddClip}
                canAddClip={canAddClip}
              />

              {clips.length > 0 && (
                <ClipList
                  clips={clips}
                  exportingId={exportingId}
                  ffmpegLoading={ffmpegLoading && exportingId !== null}
                  onExport={handleExportClip}
                  onDelete={handleDeleteClip}
                  onRename={handleRenameClip}
                  onPreview={(id) => {
                    const clip = clips.find((c) => c.id === id)
                    if (clip) playerRef.current?.playSegment(clip.in, clip.out)
                  }}
                />
              )}
            </>
          )}

          <div className="sidebar-footer">
            Use <kbd>I</kbd> / <kbd>O</kbd> to mark in/out while playing.
          </div>
        </aside>
      </main>
    </div>
  )
}
