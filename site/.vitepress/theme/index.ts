import DefaultTheme from 'vitepress/theme'
import { inBrowser } from 'vitepress'
import { initLangRedirect } from './lang-redirect.mjs'

export default {
  extends: DefaultTheme,
  enhanceApp({ router }) {
    if (inBrowser) {
      initLangRedirect({ router })
    }
  }
}
