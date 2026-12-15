import { effect, batch, signal, untrack, renderInRoot, disposeRoot, bindingEffect, disposeEffect } from '../core/signal.js'
import { createEventHandler, registerDelegatedEvent, isDelegatedEvent, needsHandlerState } from '../core/event-delegation.js'
import { resolveElementProperty } from '../core/element-props.js'
import { reconcileKeyed } from '../core/reconcile.js'

export { effect as _effect, batch as _batch, untrack as _untrack }

/** Reports whether a function should be evaluated as a plain getter. */
function isGetter(v) {
    return typeof v === 'function' && !v.isSignal
}

const SENSITIVE_ATTRS  = new Set(['href', 'src', 'srcset', 'formaction', 'xlink:href', 'data'])
const DANGEROUS_SCHEME = /^(javascript|data|vbscript|file):/i

/** Sanitizes URL-bearing DOM properties before they reach the browser. */
function sanitize(name, value) {
    if (SENSITIVE_ATTRS.has(name.toLowerCase())) {
        const trimmed = String(value).trim()
        if (DANGEROUS_SCHEME.test(trimmed)) {
            console.warn(`[fusée] Blocked potential XSS on "${name}": "${value}"`)
            return 'about:blank'
        }
    }
    return value
}

/** Creates a framework node for an element and mounts its child nodes. */
export function h(tag, props = {}, children = [], isStatic = false) {
    const el = document.createElement(tag)
    const effects = []

    if (!isStatic) {
        _applyProps(el, props, effects)
    } else {
        _applyStaticProps(el, props)
    }

    _mountChildren(el, children, effects)

    return { node: el, effects }
}

/** Creates a text node that optionally updates from a reactive getter. */
export function hText(value) {
    if (typeof value !== 'function') {
        return { node: document.createTextNode(String(value ?? '')), effects: [] }
    }

    // As _text() binds a template's placeholder: runs write `data` only when the string
    // changed. A binding that read no signal is not kept (see bindingEffect).
    const node = document.createTextNode('')
    const binding = bindingEffect(runText, node, value, null)
    return { node, effects: binding === null ? [] : [binding] }
}

// --- Leaf bindings ---------------------------------------------------------------------
// Each runs as a method of its binding node (see bindingEffect in signal.js): `this._dom` is
// the DOM node, `this._get` the getter, `this._arg` the attribute name or the last text.

function runText() {
    const next = String(this._get() ?? '')
    if (next !== this._arg) {
        this._dom.data = next
        this._arg = next
    }
}

function runAttr() {
    _applyAttr(this._dom, this._arg, this._get())
}

// A class binding remembers the class it last wrote in `_arg` (as runText does for text) and
// writes the DOM only when it changes. `_arg` starts as null when the element's class is not
// known (h(), where a static class may have been set first), so the first run always writes,
// or as '' when the element is known to have no class (a cloned template node bound by _attr):
// then a first value of '' writes nothing.
function runClass() {
    const cls = _resolveClass(this._get())
    if (cls === this._arg) return
    if (cls) this._dom.className = cls
    else this._dom.removeAttribute('class')
    this._arg = cls
}

function runShow() {
    this._dom.style.display = this._get() ? '' : 'none'
}

function runHtml() {
    this._dom.innerHTML = String(this._get() ?? '')
}

// --- Template cloning (compiled templates) ---------------------------------------------
// The compiler writes each static element subtree as HTML once; these helpers clone it and
// bind its dynamic spots. They reuse h()'s own prop and text code, so a cloned element
// behaves exactly like one built with h().

/** Returns a function that clones an HTML template, parsed once on first use. */
export function _template(html, importNode = false) {
    let root = null
    return () => {
        if (root === null) {
            // A <template> parses table parts (<tr>, <td>) and anything else as written.
            const t = document.createElement('template')
            t.innerHTML = html
            root = t.content.firstChild
        }
        // importNode upgrades custom elements defined in this document at once, as createElement does.
        return importNode ? document.importNode(root, true) : root.cloneNode(true)
    }
}

/**
 * Binds a placeholder text node, or a `<!>` marker it replaces, to a value or getter (as hText).
 * Returns the binding (null for a value, or a getter that read no signal), and also pushes it
 * to `effects` when a list is given: code compiled to collect a row's effects in one array
 * literal passes null.
 */
export function _text(node, value, effects) {
    if (node.nodeType === 8) {
        const text = document.createTextNode('')
        node.parentNode.replaceChild(text, node)
        node = text
    }
    if (typeof value !== 'function') {
        node.data = String(value ?? '')
        return null
    }
    const binding = bindingEffect(runText, node, value, null)
    if (binding !== null && effects) effects.push(binding)
    return binding
}

/** Binds one attribute or property to a getter, as _applyProps does; returns it as _text does. */
export function _attr(el, name, getter, effects) {
    // The compiler only emits _attr for a name the template does not also set statically, so
    // a cloned node has no class yet.
    const binding = name === 'class'
        ? bindingEffect(runClass, el, getter, '')
        : bindingEffect(runAttr, el, getter, name)
    if (binding !== null && effects) effects.push(binding)
    return binding
}

/** Applies props (events, directives, attributes) exactly as h() does. */
export function _bind(el, props, effects) {
    _applyProps(el, props, effects)
}

/** Replaces a `<!>` marker with a framework node (f-if, f-for, component, slot, h() element). */
export function _insert(marker, fnode, effects) {
    const parent = marker.parentNode
    if (fnode && fnode.node) {
        insertFNode(parent, fnode, marker)
        if (fnode.effects) effects.push(...fnode.effects)
    }
    parent.removeChild(marker)
}

/** Creates a reactive conditional anchored by a comment node. */
export function hIf(branches) {
    const anchor  = document.createComment('f-if')
    const effects = []

    let currentNodes  = []
    let currentBranch = -1
    // The branch's own owner: effects and onCleanup callbacks created while it renders.
    const branch = { root: null }
    const mounted = _createMountTracker()

    const cleanup = effect(() => {
        mounted.track()
        let matchIdx = -1
        for (let i = 0; i < branches.length; i++) {
            const [cond] = branches[i]
            if (cond === null || cond()) { matchIdx = i; break }
        }

        const parent = anchor.parentNode
        if (!parent) return mounted.defer()

        if (matchIdx === currentBranch) return

        _unmountNodes(currentNodes)
        disposeRoot(branch.root)
        branch.root = null
        currentNodes  = []
        currentBranch = matchIdx

        if (matchIdx === -1) return

        const [, getChildren] = branches[matchIdx]
        // In its own owner: branch effects (and those of components in it) belong to the
        // branch, not to this effect or the surrounding component, and go when it is switched.
        const children = renderInRoot(getChildren, branch)

        for (const fnode of children) {
            if (!fnode?.node) continue
            insertFNode(parent, fnode, anchor)
            currentNodes.push(fnode)
        }
    })

    effects.push(() => {
        cleanup()
        _unmountNodes(currentNodes)
        disposeRoot(branch.root)
        branch.root = null
        currentNodes = []
    })

    return {
        node: anchor,
        effects,
        _ifBranchNodes: () => currentNodes,
        _isIf: true,
        _afterInsert: mounted.resume,
    }
}

/**
 * Creates a keyed reactive list anchored by a comment node.
 * By default each row gets its item through a signal, so a row whose key stays the same
 * picks up a new item object. With `plainItems` (the compiler passes it for `:key="item"`,
 * where the key is the item itself) a row only ever shows one item: it gets the item as a
 * plain value and no signal is created.
 * With `plainKey` (implied by `plainItems`; the compiler passes it for a key that is a
 * property path of the item, such as `:key="row.id"`) `keyFn` takes the plain item, and its
 * result depends on nothing but the item. So an item that is the same object as before keeps
 * its key without a call: see _computeKeys().
 */
export function hFor(sourceGetter, renderItem, keyFn, plainItems = false, plainKey = plainItems) {
    const anchor  = document.createComment('f-for')
    const effects = []

    let entries = []
    let oldKeys  = []
    let oldList  = []
    // Whether a key of the last list fell back to the row's position: those can't be reused.
    let oldKeysByPosition = false
    let _keyEvalCurrent = null
    const keyEvaluatorGetter = () => _keyEvalCurrent
    keyEvaluatorGetter.isSignal = true
    const mounted = _createMountTracker()

    const rowOps = _createRowOps(renderItem, plainItems, 0)

    const cleanup = effect(() => {
        mounted.track()
        const list = sourceGetter() ?? []
        const parent = anchor.parentNode

        if (!parent) return mounted.defer()

        let newKeys
        if (plainKey) {
            const reuse = list !== oldList && !oldKeysByPosition
            newKeys = _computeKeys(list, oldList, oldKeys, keyFn, reuse)
            oldKeysByPosition = keysByPosition
        } else {
            newKeys = new Array(list.length)
            for (let i = 0; i < list.length; i++) {
                _keyEvalCurrent = list[i]
                const key = keyFn(keyEvaluatorGetter, i)
                // Loops without :key compile to a key of undefined; key them by position, as SSR does.
                newKeys[i] = key === undefined ? i : key
            }
        }

        // Item signals are written while rows are matched; untracked so this list effect
        // does not subscribe to them.
        // Rows whose item is the same object as last time are skipped without a call, unless
        // the array itself is the one from last time (it may have been changed in place).
        const previousItems = list === oldList ? null : oldList
        entries = untrack(() => reconcileKeyed(parent, anchor, entries, oldKeys, newKeys, list, rowOps, previousItems))
        oldKeys = newKeys
        oldList = list
    })

    effects.push(() => {
        cleanup()
        _unmountNodes(entries.map(e => e.fnode))
        for (const entry of entries) disposeRoot(entry.root)
        entries = []
        oldKeys = []
        oldList = []
    })

    return {
        node: anchor,
        effects,
        _isFor: true,
        _getNodes: () => entries.map(e => e.fnode),
        _afterInsert: mounted.resume,
    }
}

/**
 * Row operations for the shared keyed reconciler (reconcile.js), used by hFor and
 * hVirtualFor. A row created at position `i` of the reconciled items gets the index
 * `offset.value + i` (hVirtualFor reconciles a window of the list; hFor passes 0).
 */
function _createRowOps(renderItem, plainItems, offset) {
    const base = typeof offset === 'number' ? { value: offset } : offset
    return {
        create(item, i) {
            const index = base.value + i
            // Each row renders in its own owner, so its effects and onCleanup callbacks belong
            // to the row (not to this list effect or the surrounding component) and go with it.
            // `root` stays null when nothing registered with it, as for most rows.
            const entry = { fnode: null, root: null, itemSignal: null, item }
            if (plainItems) {
                entry.fnode = renderInRoot(() => renderItem(item, index), entry)
            } else {
                const itemSignal = signal(item)
                entry.itemSignal = itemSignal
                entry.fnode = renderInRoot(() => renderItem(itemSignal, index), entry)
            }
            return entry
        },
        update: (entry, item) => _setItem(entry, item),
        insert: (parent, entry, ref) => insertFNode(parent, entry.fnode, ref),
        remove: (entry) => {
            _unmountNode(entry.fnode)
            disposeRoot(entry.root)
        },
        node: (entry) => entry.fnode.node,
        clearAll: (parent, rows) => _clearRows(parent, rows),
    }
}

/**
 * A keyed list that renders only the rows in view (`f-virtual` on an f-for, JSX
 * `<VirtualFor>`): the visible rows plus `overscan` rows on each side, between two spacer
 * elements whose heights stand for the rows above and below. For lists too long for the
 * browser to lay out every row; rows must all have the same height.
 *
 * Arguments as hFor, then options:
 *   itemHeight  row height in px, a number or a getter; 0 or less measures the first row
 *   overscan    rows rendered beyond each edge of the view (default 4)
 *   scroller    the element that scrolls (default: the nearest ancestor whose overflow-y is
 *               auto or scroll, else the window)
 *
 * Rows are matched by key as in hFor, so scrolling by one row creates one row and removes
 * one; rows that stay in view are kept. A row's index is its position in the whole list.
 */
export function hVirtualFor(sourceGetter, renderItem, keyFn, options = {}) {
    const plainItems = options.plainItems ?? false
    const plainKey = options.plainKey ?? plainItems
    const overscan = options.overscan ?? 4
    const itemHeight = options.itemHeight ?? 0

    const anchor = document.createComment('f-virtual')
    const effects = []
    const mounted = _createMountTracker()
    // Bumped when scrolling or resizing moves the window, to render it again.
    const tick = signal(0)

    let entries = []
    let oldKeys = []
    let oldSlice = []
    let first = 0
    let last = 0
    let total = 0
    let top = null
    let bottom = null
    let scroller = null
    let measured = 0
    let _keyEvalCurrent = null
    const keyEvaluatorGetter = () => _keyEvalCurrent
    keyEvaluatorGetter.isSignal = true
    const offset = { value: 0 }
    const rowOps = _createRowOps(renderItem, plainItems, offset)

    const givenHeight = () => (typeof itemHeight === 'function' ? itemHeight() : itemHeight)
    const rowHeight = () => {
        const h = givenHeight()
        if (h > 0) return h
        return measured > 0 ? measured : ESTIMATED_ROW_HEIGHT
    }

    /** The rows [first, last) to render for a list of `count` rows of height `h`. */
    const windowFor = (count, h) => {
        let viewTop = 0
        let viewHeight
        if (!listening) return [0, Math.min(count, Math.ceil(window.innerHeight / h) + overscan)]
        if (scroller !== null) {
            viewTop = scroller.getBoundingClientRect().top + (scroller.clientTop || 0)
            viewHeight = scroller.clientHeight
        } else {
            viewHeight = window.innerHeight
        }
        // How far the start of the list is above the top of the view.
        const scrolled = viewTop - top.getBoundingClientRect().top
        const from = Math.max(0, Math.floor(scrolled / h) - overscan)
        if (from >= count) {
            // Scrolled past the end (the list got shorter): the last screenful, until the
            // browser moves the scroll position back and the view is read again.
            return [Math.max(0, count - Math.ceil(viewHeight / h) - overscan), count]
        }
        const to = Math.min(count, Math.max(from, Math.ceil((scrolled + viewHeight) / h) + overscan))
        return [from, to]
    }

    // On scroll and resize: render again only when the window moved.
    const onViewChange = () => {
        if (top === null || !top.isConnected) return
        const [from, to] = windowFor(total, rowHeight())
        if (from !== first || to !== last) tick(untrack(tick) + 1)
    }
    const target = () => scroller ?? window

    // The list is often rendered before its element is in the document (a template is built
    // detached, then inserted), when neither the scroller nor any position can be known. Until
    // then the window is the first screenful; once connected, the scroller is looked up, the
    // listeners are added and the window is placed.
    let listening = false
    let pendingFrame = null
    const nextFrame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (fn) => setTimeout(fn, 16)
    const cancelFrame = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout
    const connect = () => {
        pendingFrame = null
        if (listening || top === null) return
        if (!top.isConnected) {
            pendingFrame = nextFrame(connect)
            return
        }
        scroller = options.scroller ?? _findScroller(top.parentNode)
        target().addEventListener('scroll', onViewChange, { passive: true })
        window.addEventListener('resize', onViewChange, { passive: true })
        listening = true
        onViewChange()
    }

    const cleanup = effect(() => {
        mounted.track()
        tick()
        const list = sourceGetter() ?? []
        const parent = anchor.parentNode

        if (!parent) return mounted.defer()

        if (top === null) {
            top = _createSpacer(parent)
            bottom = _createSpacer(parent)
            parent.insertBefore(top, anchor)
            parent.insertBefore(bottom, anchor)
            queueMicrotask(connect)
        }

        total = list.length
        const h = rowHeight()
        ;[first, last] = windowFor(total, h)
        const slice = list.slice(first, last)

        const keys = new Array(slice.length)
        for (let i = 0; i < slice.length; i++) {
            let key
            if (plainKey) {
                key = keyFn(slice[i], first + i)
            } else {
                _keyEvalCurrent = slice[i]
                key = keyFn(keyEvaluatorGetter, first + i)
            }
            keys[i] = key === undefined ? first + i : key
        }

        top.style.height = `${first * h}px`
        bottom.style.height = `${(total - last) * h}px`
        offset.value = first
        // The old slice is a copy taken when it was rendered, so it holds the items its rows
        // last got even when the list array was changed in place.
        entries = untrack(() => reconcileKeyed(parent, bottom, entries, oldKeys, keys, slice, rowOps, oldSlice))
        oldKeys = keys
        oldSlice = slice

        // No height given: measure the first row once one is laid out, and place the window
        // again if the estimate was off.
        if (measured === 0 && entries.length > 0 && !(untrack(givenHeight) > 0)) {
            const node = entries[0].fnode.node
            const height = node.nodeType === 1 ? node.getBoundingClientRect().height : 0
            if (height > 0) {
                measured = height
                if (height !== h) queueMicrotask(onViewChange)
            }
        }
    })

    effects.push(() => {
        cleanup()
        if (pendingFrame !== null) cancelFrame(pendingFrame)
        if (listening) {
            target().removeEventListener('scroll', onViewChange)
            window.removeEventListener('resize', onViewChange)
            listening = false
        }
        _unmountNodes(entries.map(e => e.fnode))
        for (const entry of entries) disposeRoot(entry.root)
        top?.remove()
        bottom?.remove()
        top = bottom = null
        entries = []
        oldKeys = []
        oldSlice = []
    })

    return {
        node: anchor,
        effects,
        _isFor: true,
        _getNodes: () => entries.map(e => e.fnode),
        _afterInsert: mounted.resume,
    }
}

// Row height assumed until the first row can be measured, when no height is given.
const ESTIMATED_ROW_HEIGHT = 32

/**
 * A spacer that takes the height of the rows it stands for. It is an element the parent may
 * hold (a table row in a table section, a list item in a list), so the parent stays valid.
 */
function _createSpacer(parent) {
    const tag = parent.nodeName.toUpperCase()
    let spacer
    if (tag === 'TBODY' || tag === 'THEAD' || tag === 'TFOOT' || tag === 'TABLE') {
        spacer = document.createElement('tr')
        const cell = document.createElement('td')
        cell.colSpan = 1000
        cell.style.cssText = 'padding:0;border:0'
        spacer.appendChild(cell)
    } else if (tag === 'UL' || tag === 'OL' || tag === 'MENU') {
        spacer = document.createElement('li')
        spacer.style.listStyle = 'none'
    } else {
        spacer = document.createElement('div')
    }
    spacer.style.margin = '0'
    spacer.style.padding = '0'
    spacer.style.border = '0'
    spacer.style.visibility = 'hidden'
    spacer.setAttribute('aria-hidden', 'true')
    spacer.setAttribute('data-f-virtual-spacer', '')
    return spacer
}

/** The nearest ancestor that scrolls vertically, or null for the window. */
function _findScroller(from) {
    for (let el = from; el && el.nodeType === 1; el = el.parentElement) {
        const overflowY = getComputedStyle(el).overflowY
        if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return el
    }
    return null
}

/**
 * The keys of a list whose key function takes the plain item and depends on nothing else.
 * With `reuse`, an item that is the same object as in the last list keeps its key: the
 * common start and end of the two lists (which covers removals, inserts and appends), and,
 * between them, an item at the same position as before (which covers a swap or an update).
 * A swap of two rows of 10,000 calls the key function twice instead of 10,000 times.
 * `reuse` is false for an array changed in place (its old items are gone) and after a list
 * where a key fell back to its position (that key would not move with its item); whether
 * this list has such a key is left in `keysByPosition`.
 * A key is read when its item enters the list: like a binding that reads the key, which is
 * read once per row, it assumes an item's key fields are not changed in place.
 */
let keysByPosition = false

function _computeKeys(list, oldList, oldKeys, keyFn, reuse) {
    const newLen = list.length
    const keys = new Array(newLen)
    let byPosition = false
    let start = 0
    let end = newLen - 1

    if (reuse) {
        const oldLen = oldList.length
        const min = newLen < oldLen ? newLen : oldLen
        while (start < min && list[start] === oldList[start]) {
            keys[start] = oldKeys[start]
            start++
        }
        let oldEnd = oldLen - 1
        while (end >= start && oldEnd >= start && list[end] === oldList[oldEnd]) {
            keys[end] = oldKeys[oldEnd]
            end--
            oldEnd--
        }
        for (let i = start; i <= end; i++) {
            const item = list[i]
            if (i < oldLen && item === oldList[i]) {
                keys[i] = oldKeys[i]
                continue
            }
            const key = keyFn(item, i)
            if (key === undefined) byPosition = true
            keys[i] = key === undefined ? i : key
        }
    } else {
        for (let i = 0; i < newLen; i++) {
            const key = keyFn(list[i], i)
            if (key === undefined) byPosition = true
            keys[i] = key === undefined ? i : key
        }
    }

    keysByPosition = byPosition
    return keys
}

/**
 * Unmounts every row. When the rows are the only elements in the parent, the parent is emptied
 * in one operation instead of one removeChild per row, and its other nodes (the anchor, template
 * whitespace, text) are put back in order.
 */
function _clearRows(parent, rows) {
    // One pass over the rows disposes their owners and checks they are all elements, with no
    // array of their fnodes to build first.
    let rowsAreElements = true
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        disposeRoot(row.root)
        if (row.fnode.node.nodeType !== 1) rowsAreElements = false
    }

    if (rowsAreElements && parent.childElementCount === rows.length) {
        const kept = []
        for (let n = parent.firstChild; n; n = n.nextSibling) {
            if (n.nodeType !== 1) kept.push(n)
        }
        for (let i = 0; i < rows.length; i++) _disposeEffects(rows[i].fnode)
        parent.textContent = ''
        parent.append(...kept)
        return
    }
    for (let i = 0; i < rows.length; i++) _unmountNode(rows[i].fnode)
}

/**
 * Gives a kept row its item. The row remembers the item it last got, so an unchanged row
 * costs one comparison (every row of a long list is checked on each change) and the item
 * signal is only touched when the item really changed.
 */
function _setItem(entry, item) {
    if (entry.item === item) return
    entry.item = item
    // Plain rows are keyed by the item itself, so they never get here with a new item.
    if (entry.itemSignal !== null) entry.itemSignal(item)
}

/**
 * hIf/hFor are built before their anchor has a parent (children are created before the
 * element that holds them), so their first render waits until insertFNode() places the
 * anchor and calls _afterInsert.
 */
function _createMountTracker() {
    const tick = signal(0)
    let pending = false
    return {
        track: () => tick(),
        defer: () => { pending = true },
        resume: () => {
            if (!pending) return
            pending = false
            tick(untrack(tick) + 1)
        }
    }
}

/**
 * Inserts a framework node (and slot nodes it carries) before ref, then lets anchor-based
 * nodes (hIf/hFor) render now that they have a parent.
 */
export function insertFNode(parent, fnode, ref = null) {
    parent.insertBefore(fnode.node, ref)
    if (fnode._isSlot && fnode._slotNodes) {
        for (const sn of fnode._slotNodes) {
            if (sn?.node) insertFNode(parent, sn, ref)
        }
    }
    if (typeof fnode._afterInsert === 'function') fnode._afterInsert()
}

/** Marks a slots object whose outlets must stay native `<slot>` elements (shadow DOM). */
export const NATIVE_SLOTS = Symbol.for('fusee.nativeSlots')

export function hSlot(slots, name, fallback = []) {
    if (slots?.[NATIVE_SLOTS]) {
        return h('slot', name === 'default' ? {} : { name }, fallback)
    }

    const anchor = document.createComment(`slot:${name}`)
    const effects = []
    const slotFn = slots?.[name]
    const nodes = typeof slotFn === 'function' ? slotFn() : fallback
    return {
        node: anchor,
        effects,
        _slotNodes: nodes,
        _isSlot: true,
    }
}

export function createComponent(name, ComponentFn, rawProps = {}, rawSlots = {}) {
    if (!ComponentFn) {
        console.warn(`[fusée] Component "${name}" is not registered`)
        const placeholder = document.createComment(`missing:${name}`)
        return { node: placeholder, effects: [] }
    }

    const resolvedProps = _resolveComponentProps(rawProps)
    const listeners = {}
    const slots = {}

    for (const [key, value] of Object.entries(rawProps)) {
        if (key.startsWith('on:')) {
            listeners[key.slice(3)] = value
        }
    }

    for (const [slotName, slotFn] of Object.entries(rawSlots)) {
        slots[slotName] = slotFn
    }

    const container = document.createElement('div')
    container.setAttribute('data-fusee-component', name)

    const api = ComponentFn(resolvedProps, { listeners, slots })
    api.render(container)
    const root = container.firstElementChild ?? container

    const effects = []
    effects.push(() => api.unmount())

    return { node: root, effects, _component: api }
}

function _applyProps(el, props, effects) {
    for (const key in props) {
        // `key` only identifies list rows (f-for, JSX <For>); it is never rendered.
        if (key === 'key') continue
        const value = props[key]
        if (key.startsWith('@')) {
            const eventName = key.slice(1)
            const { handler, modifiers = [] } = value
            // Timer state only for debounce/throttle; a plain @click allocates none.
            const handlerState = needsHandlerState(modifiers)
                ? { timeoutId: null, throttleTimeoutId: null, lastRun: 0 }
                : null
            const wrappedHandler = createEventHandler(handler, modifiers, null, null, handlerState)

            let cleanup
            if (isDelegatedEvent(eventName)) {
                cleanup = registerDelegatedEvent(el, eventName, wrappedHandler, { modifiers, handlerState })
            } else {
                el.addEventListener(eventName, wrappedHandler)
                cleanup = () => el.removeEventListener(eventName, wrappedHandler)
            }
            effects.push(cleanup)
            continue
        }

        if (key === 'f-show') {
            const binding = bindingEffect(runShow, el, value, null)
            if (binding !== null) effects.push(binding)
            continue
        }

        if (key === 'f-html') {
            const binding = bindingEffect(runHtml, el, value, null)
            if (binding !== null) effects.push(binding)
            continue
        }

        if (key === 'f-model') {
            const sig = value()
            const cleanup = effect(() => {
                const v = typeof sig === 'function' ? sig() : sig
                if (el.value !== String(v ?? '')) el.value = String(v ?? '')
            })
            effects.push(cleanup)
            continue
        }

        if (key === 'f-ref') {
            el.dispatchEvent(new CustomEvent('fusee:ref', {
                detail: { name: value },
                bubbles: true,
            }))
            continue
        }

        if (key === 'f-once') continue

        if (typeof value !== 'function') {
            _applyAttr(el, key, value)
            continue
        }

        // Leaf binding: no owner, and its state on the node (see bindingEffect).
        const binding = key === 'class'
            ? bindingEffect(runClass, el, value, null)
            : bindingEffect(runAttr, el, value, key)
        if (binding !== null) effects.push(binding)
    }
}

function _applyStaticProps(el, props) {
    for (const key in props) {
        if (key === 'key') continue
        const value = props[key]
        if (key.startsWith('@') || key.startsWith('f-')) 
            continue
        if (typeof value !== 'function') 
            _applyAttr(el, key, value)
    }
}

function _applyAttr(el, name, value) {
    if (name === 'class') {
        const cls = _resolveClass(value)
        if (cls) el.className = cls
        else el.removeAttribute('class')
        return
    }

    if (name === 'style') {
        if (value !== null && typeof value === 'object') {
            for (const k in value) el.style[k] = value[k]
        } else {
            el.style.cssText = String(value ?? '')
        }
        return
    }

    const elementProp = resolveElementProperty(el, name, value)
    if (elementProp) {
        el[elementProp] = value
        return
    }

    if (name in el && typeof el[name] !== 'undefined' && name !== 'type') {
        try {
            el[name] = value
            return
        } catch (_) {
            return
        }
    }

    if (typeof value === 'boolean') {
        value ? el.setAttribute(name, '') : el.removeAttribute(name)
        return
    }

    if (value == null) {
        el.removeAttribute(name)
        return
    }

    el.setAttribute(name, sanitize(name, String(value)))
}

function _resolveClass(value) {
    if (typeof value === 'string') 
        return value
    if (Array.isArray(value)) 
        return value.filter(Boolean).join(' ')
    if (value && typeof value === 'object') 
        return Object.entries(value).filter(([, v]) => !!v).map(([k]) => k).join(' ')
    return String(value ?? '')
}

function _mountChildren(parent, children, parentEffects) {
    const mounted = []

    for (const fnode of children) {
        if (!fnode || !fnode.node) continue

        insertFNode(parent, fnode)

        if (fnode.effects) parentEffects.push(...fnode.effects)
        mounted.push(fnode)
    }

    return mounted
}

function _disposeEffects(fnode) {
    const effects = fnode.effects
    if (!effects) return
    for (let i = effects.length - 1; i >= 0; i--) disposeEffect(effects[i])
}

function _unmountNodes(fnodes) {
    for (const fnode of fnodes) _unmountNode(fnode)
}

function _unmountNode(fnode) {
    if (!fnode) return

    _disposeEffects(fnode)

    if (fnode.node?.parentNode) {
        fnode.node.parentNode.removeChild(fnode.node)
    }

    if (fnode._ifBranchNodes) {
        _unmountNodes(fnode._ifBranchNodes())
    }

    if (fnode._getNodes) {
        _unmountNodes(fnode._getNodes())
    }
}

function _resolveComponentProps(rawProps) {
    const resolved = {}

    for (const [key, value] of Object.entries(rawProps)) {
        if (key.startsWith('on:')) continue

        if (isGetter(value)) {
            Object.defineProperty(resolved, key, {
                get: value,
                enumerable: true,
                configurable: true,
            })
        } else {
            resolved[key] = value
        }
    }

    return resolved
}

export function mount(renderFn, ctx, components, container) {
    const fnodes  = renderFn(ctx, components)
    const effects = []

    for (const fnode of fnodes) {
        if (!fnode?.node) continue
        insertFNode(container, fnode)
        if (fnode.effects) effects.push(...fnode.effects)
    }

    return {
        unmount() {
            _unmountNodes(fnodes)
            container.innerHTML = ''
        }
    }
}