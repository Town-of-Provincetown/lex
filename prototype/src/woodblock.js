// Keep the portable reader self-contained. Only a WoodBlock frame needs the kit.
;(() => {
  if (parent === window || new URLSearchParams(location.search).get('embed') !== 'woodblock') return
  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = '/design-system/kit/v1/kit.css'
  document.head.append(style)
  for (const src of ['/design-system/system.js', '/design-system/kit/v1/tool.js']) {
    const script = document.createElement('script')
    script.async = false
    script.src = src
    if (src.endsWith('/tool.js')) script.onload = connect
    document.head.append(script)
  }

  function connect() {
    const kit = window.woodblockKit
    const banner = document.querySelector('#library-banner')
    banner.replaceWith(banner.content)
    const search = document.querySelector('#find input')
    const compact = matchMedia('(max-width: 520px)')
    const hint = () => {
      search.placeholder = compact.matches ? 'Keyword or §' : 'Search by keyword or section number'
    }
    compact.addEventListener('change', hint)
    hint()
    // Keep local draft actions available without crowding the public search bar.
    const account = document.querySelector('#account-slot')
    const actions = document.querySelector('#library-actions')
    function placeActions() {
      const library = document.querySelector('#view .catalog, #view .workspace')
      const inFooter = library && account.querySelector('a[href="#export-drafts"]')
      const container = inFooter ? actions : search.closest('.wrap')
      if (account.parentElement !== container) container.append(account)
    }
    new MutationObserver(placeActions).observe(account, {childList:true})
    new MutationObserver(placeActions).observe(document.querySelector('#view'), {childList:true})
    placeActions()
    const sections = new Set(['home', 'catalog', 'structure', 'review', 'lab'])
    const route = () => {
      const id = location.hash.slice(1).split('/')[0]
      return !id ? 'home' : sections.has(id) ? id : 'catalog'
    }
    let current = route()
    // Keep searches, citation IDs and private workspace routes inside Lex.
    kit.connect({
      id: 'lex',
      route,
      go(path) {
        if (!sections.has(path)) return false
        // Acknowledge an echoed section without losing a local search or citation.
        if (path !== current) {
          current = path
          kit.replaceHash(path)
        }
        return true
      },
      follow(url) {
        if (url.origin !== location.origin || url.pathname !== location.pathname) return null
        const hash = url.hash.slice(1)
        if (hash === 'catalog' && current === 'catalog') return null
        return sections.has(hash) ? hash : null
      }
    })
    // Lex also navigates programmatically, for example when typing in search.
    window.addEventListener('hashchange', () => {
      if (current === route()) return
      current = route()
      window.woodblock.notify(current)
    })
  }
})()
