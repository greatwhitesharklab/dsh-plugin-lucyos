/**
 * Client-only language routing for the LucyOS site.
 *
 * Default is English. When the browser language starts with `zh` and the visitor
 * has never chosen a language by hand, load the matching page under `/zh/`.
 * A manual language switch is remembered in localStorage so the redirect never
 * fights the visitor's choice; without JavaScript (and for crawlers) the
 * statically built English page is served as-is.
 */

export const LANG_CHOICE_KEY = 'lucyos.lang.choice'

/**
 * @param {string} path
 * @returns {boolean}
 */
export function isZhPath(path) {
  return path === '/zh' || path.startsWith('/zh/')
}

/**
 * @param {string} path
 * @returns {string}
 */
function stripQueryAndHash(path) {
  const index = path.search(/[?#]/)
  return (index === -1 ? path : path.slice(0, index)) || '/'
}

/**
 * @param {string} base
 * @returns {string}
 */
function normalizeBase(base) {
  if (!base || base === '/') return ''
  return base.endsWith('/') ? base.slice(0, -1) : base
}

/**
 * @param {string} pathname
 * @param {string} base
 * @returns {string}
 */
function stripBase(pathname, base) {
  const prefix = normalizeBase(base)
  if (prefix && (pathname === prefix || pathname.startsWith(prefix + '/'))) {
    return pathname.slice(prefix.length) || '/'
  }
  return pathname || '/'
}

/**
 * @param {string} path
 * @returns {string}
 */
function toZhPath(path) {
  if (path === '/' || path === '') return '/zh/'
  if (isZhPath(path)) return path
  return '/zh' + (path.startsWith('/') ? path : '/' + path)
}

/**
 * @returns {'en' | 'zh' | null}
 */
function readChoice() {
  try {
    const value = window.localStorage.getItem(LANG_CHOICE_KEY)
    return value === 'zh' || value === 'en' ? value : null
  } catch {
    return null
  }
}

/**
 * @param {'en' | 'zh'} lang
 */
function writeChoice(lang) {
  try {
    window.localStorage.setItem(LANG_CHOICE_KEY, lang)
  } catch {
    // Storage can be unavailable (private mode / policy); navigation still works.
  }
}

/**
 * @returns {boolean}
 */
function browserPrefersZh() {
  if (typeof navigator === 'undefined') return false
  const primary =
    typeof navigator.language === 'string' && navigator.language !== ''
      ? navigator.language
      : Array.isArray(navigator.languages) && typeof navigator.languages[0] === 'string'
        ? navigator.languages[0]
        : ''
  return primary.toLowerCase().startsWith('zh')
}

/**
 * @param {{ router?: { onAfterRouteChange?: (to: string) => unknown }, base?: string }} [options]
 * @returns {{ maybeRedirect: (path?: string) => boolean } | null}
 */
export function initLangRedirect(options = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null

  const base = options.base || '/'
  const router = options.router

  /**
   * @param {string} rawPath
   * @returns {boolean} true when a redirect was issued
   */
  const maybeRedirect = (rawPath) => {
    const path = stripQueryAndHash(stripBase(rawPath || window.location.pathname, base))
    if (isZhPath(path)) return false
    if (readChoice() !== null) return false
    if (!browserPrefersZh()) return false

    const target =
      normalizeBase(base) + toZhPath(path) + window.location.search + window.location.hash
    window.location.replace(target)
    return true
  }

  if (!window.__lucyosLangRedirectClickBound) {
    window.__lucyosLangRedirectClickBound = true
    document.addEventListener(
      'click',
      (event) => {
        const target = event.target
        if (!target || typeof target.closest !== 'function') return
        const anchor = target.closest('a[href]')
        if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return

        let url
        try {
          url = new URL(anchor.getAttribute('href') || anchor.href, window.location.href)
        } catch {
          return
        }
        if (url.origin !== window.location.origin) return

        const from = stripBase(window.location.pathname, base)
        const to = stripBase(url.pathname, base)
        // VitePress may already have pushed the destination into history.
        if (!anchor.classList.contains('locale') && isZhPath(from) === isZhPath(to)) return

        writeChoice(isZhPath(to) ? 'zh' : 'en')
      },
      true
    )
  }

  if (router && !router.__lucyosLangRedirectHooked) {
    router.__lucyosLangRedirectHooked = true
    const previous = router.onAfterRouteChange
    router.onAfterRouteChange = async (to) => {
      if (typeof previous === 'function') await previous(to)
      maybeRedirect(to)
    }
  }

  maybeRedirect(window.location.pathname)
  return { maybeRedirect }
}
