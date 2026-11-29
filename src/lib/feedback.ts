// Feedback via the hosted widget at feedback.chrissabato.com (app slug "livecut").
// The widget renders its own dialog in a Shadow DOM; it's themed to match LiveCut
// through the --fb-* variables in app.css. We hide its floating launcher and
// open it from the header button instead.

const WIDGET_SRC = 'https://feedback.chrissabato.com/widget.js'
const APP_SLUG = 'livecut'

declare global {
  interface Window {
    FeedbackWidget?: {
      open: (prefill?: { type?: string; title?: string; body?: string }) => void
      close: () => void
    }
    FeedbackMeta?: Record<string, unknown> | (() => Record<string, unknown>)
  }
}

let loading: Promise<void> | null = null

/** Inject the widget script once. Resolves when FeedbackWidget is available. */
export function loadFeedbackWidget(version: string): Promise<void> {
  if (window.FeedbackWidget) return Promise.resolve()
  if (loading) return loading

  loading = new Promise<void>((resolve, reject) => {
    const s = document.createElement('script')
    s.src = WIDGET_SRC
    s.async = true
    s.dataset.app = APP_SLUG
    s.dataset.version = version
    s.dataset.button = 'false'
    s.dataset.theme = 'dark' // LiveCut is dark-only
    s.dataset.heading = 'Send feedback'
    s.onload = () => (window.FeedbackWidget ? resolve() : reject(new Error('widget missing')))
    s.onerror = () => {
      loading = null // allow a retry on the next attempt
      s.remove()
      reject(new Error('Failed to load feedback widget'))
    }
    document.head.appendChild(s)
  })
  return loading
}

/** Context attached to every submission. Called by the widget at submit time. */
export function setFeedbackMeta(getMeta: () => Record<string, unknown>) {
  window.FeedbackMeta = getMeta
}

export function openFeedback() {
  window.FeedbackWidget?.open()
}
