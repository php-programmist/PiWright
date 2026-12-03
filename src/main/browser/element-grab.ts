/** In-page element serialization (Runtime.callFunctionOn, returnByValue).
 *  Hash classes (css-xxxx, sc-xxxx, css-modules __hash) are omitted from the selector.
 *  The selector must be unique: querySelectorAll(selector).length === 1.
 *  Secret attribute values become [redacted] before the html clip. */
export const ELEMENT_GRAB_FN = `function() {
  const SECRET = /token|authorization|cookie|password|secret|api[-_]?key/i
  const STYLES = ['display','position','color','background-color','font-size','font-weight','line-height','width','height','margin','padding','border','box-sizing','overflow','text-align','opacity']
  const HTML_LIMIT = 4096
  const TEXT_LIMIT = 400
  const isHashClass = (cls) => {
    if (typeof cls !== 'string' || cls.length === 0) return true
    if (/^css-[A-Za-z0-9_-]+$/.test(cls)) return true
    if (/^sc-[A-Za-z0-9]+$/.test(cls)) return true
    if (/__[A-Za-z0-9]{5,}$/.test(cls)) return true
    return cls.split(/[-_]/).filter(Boolean).some((part) => part.length >= 5 && /[0-9]/.test(part) && /[A-Za-z]/.test(part))
  }
  const clip = (value, limit) => (value.length <= limit ? value : value.slice(0, limit))
  const flat = (value) => String(value ?? '').replace(/\\s+/g, ' ').trim()
  const escapeCss = (value) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value)
  const segment = (el) => {
    const tag = el.tagName.toLowerCase()
    const id = el.id
    if (id && !isHashClass(id)) {
      const idSel = '#' + escapeCss(id)
      if (document.querySelectorAll(idSel).length === 1) return idSel
    }
    const classes = []
    for (const cls of el.classList) {
      if (isHashClass(cls)) continue
      classes.push('.' + escapeCss(cls))
      if (classes.length === 2) break
    }
    const classSel = classes.join('')
    const plain = tag + classSel
    if (document.querySelectorAll(plain).length === 1) return plain
    const parent = el.parentElement
    if (parent) {
      const siblings = [...parent.children].filter((child) => child.tagName === el.tagName)
      if (siblings.length > 1) return tag + ':nth-of-type(' + (siblings.indexOf(el) + 1) + ')' + classSel
    }
    return plain
  }
  const selectorOf = (el) => {
    const parts = []
    let node = el
    while (node && node.nodeType === 1) {
      parts.unshift(segment(node))
      const full = parts.join(' > ')
      if (document.querySelectorAll(full).length === 1) return full
      if (node === document.body || node === document.documentElement) break
      node = node.parentElement
    }
    return parts.join(' > ')
  }
  const redact = (node) => {
    if (!node || node.nodeType !== 1) return
    const type = node.getAttribute && node.getAttribute('type')
    for (const attr of [...node.attributes]) {
      if (SECRET.test(attr.name) || (type === 'password' && attr.name === 'value')) attr.value = '[redacted]'
    }
    for (const child of node.children) redact(child)
  }
  try {
    const el = this
    const rect = el.getBoundingClientRect()
    const round = (n) => Math.round(n)
    const box = (dx, dy) => ({ x: round(rect.x + dx), y: round(rect.y + dy), width: round(rect.width), height: round(rect.height) })
    const clone = el.cloneNode(true)
    redact(clone)
    const styles = {}
    const computed = getComputedStyle(el)
    for (const prop of STYLES) styles[prop] = computed.getPropertyValue(prop)
    const prev = el.previousElementSibling ? el.previousElementSibling.textContent : ''
    const next = el.nextElementSibling ? el.nextElementSibling.textContent : ''
    const own = el.textContent || ''
    const parentText = el.parentElement ? el.parentElement.textContent || '' : ''
    const parentRest = parentText.replace(own, '')
    return {
      ok: true,
      tag: el.tagName.toLowerCase(),
      selector: selectorOf(el),
      text: clip(flat(el.innerText != null ? el.innerText : own), TEXT_LIMIT),
      nearby: clip(flat([prev, next, parentRest].join(' ')), TEXT_LIMIT),
      htmlSnippet: clip(clone.outerHTML || '', HTML_LIMIT),
      styles,
      rect: { viewport: box(0, 0), page: box(window.scrollX || 0, window.scrollY || 0) }
    }
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) }
  }
}`
