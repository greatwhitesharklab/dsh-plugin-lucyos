import DefaultTheme from 'vitepress/theme-without-fonts'
import Layout from './Layout.vue'
import './custom.css'
import { inBrowser } from 'vitepress'
import { initLangRedirect } from './lang-redirect.mjs'

export default {
  Layout,
  extends: DefaultTheme,
  enhanceApp({ router }) {
    if (inBrowser) {
      initLangRedirect({ router })
    }
  }
}
