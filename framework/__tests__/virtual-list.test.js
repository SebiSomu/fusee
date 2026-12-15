import { describe, it, expect, vi, afterEach } from 'vitest'
import * as hRuntime from '../core/h.js'
import { signal, selector, batch } from '../core/signal.js'
import { VirtualFor } from '../core/jsx-runtime.js'
import { mountTemplate } from '../core/compiler.js'

// Weak area 6 of PERFORMANCE_PLAN_2: a list that renders only the rows in view
// (hVirtualFor; `f-virtual` in compiled templates, <VirtualFor> in JSX).
// jsdom has no layout, so these tests give the scroller, the spacers and the rows their
// positions: the view is VIEW px high, rows are ROW px high, and the list starts at the top of
// the scroller, moved up by `scrollTop`.

const ROW = 30
const VIEW = 300
const OVERSCAN = 4
const tick = () => new Promise(r => setTimeout(r, 0))

let layout = null
afterEach(() => {
    vi.restoreAllMocks()
    layout = null
    document.body.innerHTML = ''
})

/** A scroller in the document, and the fake layout the list reads. */
function makeScroller({ rowHeight = ROW } = {}) {
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => VIEW })
    document.body.appendChild(scroller)
    layout = { scroller, scrollTop: 0, rowHeight }
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
        let top = 0
        let height = 0
        if (layout && this === layout.scroller) {
            height = VIEW
        } else if (this.hasAttribute('data-f-virtual-spacer')) {
            // Only the top spacer's position is read: the list starts there.
            top = -layout.scrollTop
        } else if (this.nodeName === 'TR' || this.nodeName === 'LI' || this.nodeName === 'P') {
            height = layout.rowHeight
        }
        return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top }
    })
    return scroller
}

function scrollTo(px) {
    layout.scrollTop = px
    layout.scroller.dispatchEvent(new Event('scroll'))
}

const makeItems = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ id: from + i, label: signal(`row ${from + i}`) }))

/** A <ul> virtual list in the scroller; rows show "id:index". */
function mountList(items, options = {}) {
    const scroller = makeScroller(options.layout)
    const ul = document.createElement('ul')
    scroller.appendChild(ul)
    const indexes = []
    const list = hRuntime.hVirtualFor(
        () => items(),
        (item, i) => {
            indexes.push(i)
            return hRuntime.h('li', {}, [hRuntime.hText(() => `${item().id}:${i}:${item().label()}`)])
        },
        (getter) => getter().id,
        { itemHeight: options.itemHeight ?? ROW, overscan: OVERSCAN }
    )
    hRuntime.insertFNode(ul, list)
    const rows = () => [...ul.querySelectorAll('li:not([data-f-virtual-spacer])')]
    const spacers = () => [...ul.querySelectorAll('[data-f-virtual-spacer]')].map(s => s.style.height)
    return { ul, list, rows, ids: () => rows().map(li => Number(li.textContent.split(':')[0])), spacers, indexes }
}

describe('hVirtualFor()', () => {
    it('renders the rows in view plus the overscan, between two spacers', async () => {
        const items = signal(makeItems(10000))
        const l = mountList(items)
        await tick()
        // 10 rows in view + 4 below (none above at the top).
        expect(l.ids()).toEqual(Array.from({ length: 14 }, (_, i) => i + 1))
        expect(l.spacers()).toEqual(['0px', `${(10000 - 14) * ROW}px`])
        // The spacers sit around the rows.
        expect(l.ul.firstElementChild.hasAttribute('data-f-virtual-spacer')).toBe(true)
        expect(l.ul.lastElementChild.hasAttribute('data-f-virtual-spacer')).toBe(true)
    })

    it('moves the window when scrolled, keeping the rows that stay in view', async () => {
        const items = signal(makeItems(10000))
        const l = mountList(items)
        await tick()

        scrollTo(100 * ROW)
        expect(l.ids()[0]).toBe(97)
        expect(l.ids()).toHaveLength(OVERSCAN + 10 + OVERSCAN)
        expect(l.spacers()[0]).toBe(`${96 * ROW}px`)

        const kept = l.rows()[1]
        l.indexes.length = 0
        scrollTo(101 * ROW)
        expect(l.ids()[0]).toBe(98)
        expect(l.rows()[0]).toBe(kept)
        // One row left the window and one came in.
        expect(l.indexes).toEqual([114])

        // 5 px further: a row shows partly at the bottom, so one more row; none leaves.
        const first = l.rows()[0]
        scrollTo(101 * ROW + 5)
        expect(l.ids()[0]).toBe(98)
        expect(l.rows()[0]).toBe(first)
        expect(l.ids()).toHaveLength(19)
        // Within the same rows: nothing to render.
        l.indexes.length = 0
        scrollTo(101 * ROW + 10)
        expect(l.indexes).toEqual([])
    })

    it('gives a row its index in the whole list', async () => {
        const items = signal(makeItems(1000))
        const l = mountList(items)
        await tick()
        scrollTo(500 * ROW)
        expect(l.rows()[0].textContent).toBe('497:496:row 497')
    })

    it('updates visible rows, follows list changes and empties', async () => {
        const items = signal(makeItems(1000))
        const l = mountList(items)
        await tick()
        batch(() => items()[2].label('changed'))
        expect(l.rows()[2].textContent).toBe('3:2:changed')

        items(items().slice(5))
        expect(l.ids()[0]).toBe(6)
        expect(l.spacers()[1]).toBe(`${(995 - 14) * ROW}px`)

        // Shorter than the view: every row, no spacer height.
        items(makeItems(3, 5000))
        expect(l.ids()).toEqual([5000, 5001, 5002])
        expect(l.spacers()).toEqual(['0px', '0px'])

        items([])
        expect(l.rows()).toHaveLength(0)
    })

    it('stays in range when scrolled past the end after the list shrank', async () => {
        const items = signal(makeItems(1000))
        const l = mountList(items)
        await tick()
        scrollTo(900 * ROW)
        items(items().slice(0, 100))
        expect(l.ids().at(-1)).toBe(100)
        expect(l.spacers()[1]).toBe('0px')
    })

    it('measures the first row when no height is given', async () => {
        const items = signal(makeItems(1000))
        const l = mountList(items, { itemHeight: 0, layout: { rowHeight: 50 } })
        await tick()
        await tick()
        // 300 / 50 = 6 rows in view + 4 below.
        expect(l.ids()).toHaveLength(10)
        scrollTo(100 * 50)
        expect(l.ids()[0]).toBe(97)
    })

    it('removes its rows, spacers and listeners when unmounted', async () => {
        const items = signal(makeItems(1000))
        const l = mountList(items)
        await tick()
        for (let i = l.list.effects.length - 1; i >= 0; i--) l.list.effects[i]()
        expect(l.ul.querySelectorAll('li')).toHaveLength(0)
        // A scroll after unmount renders nothing and throws nothing.
        scrollTo(300 * ROW)
        items(makeItems(5))
        expect(l.ul.querySelectorAll('li')).toHaveLength(0)
    })

    it('keeps a selection right for rows that scroll out and back in', async () => {
        const items = signal(makeItems(1000))
        const selectedId = signal(2)
        const isSelected = selector(selectedId)
        const scroller = makeScroller()
        const ul = document.createElement('ul')
        scroller.appendChild(ul)
        hRuntime.insertFNode(ul, hRuntime.hVirtualFor(
            () => items(),
            (item) => hRuntime.h('li', { class: () => (isSelected(item.id) ? 'on' : '') }, [hRuntime.hText(String(item.id))]),
            (item) => item,
            { plainItems: true, itemHeight: ROW, overscan: OVERSCAN }
        ))
        await tick()
        const selected = () => [...ul.querySelectorAll('li.on')].map(li => li.textContent)
        expect(selected()).toEqual(['2'])
        scrollTo(500 * ROW)
        expect(selected()).toEqual([])
        selectedId(3)
        scrollTo(0)
        expect(selected()).toEqual(['3'])
    })
})

describe('the view', () => {
    it('is the window when no ancestor scrolls', async () => {
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
            return { top: this.hasAttribute('data-f-virtual-spacer') ? -window.__fakeScrollY : 0, height: ROW, bottom: 0, left: 0, right: 0, width: 0, x: 0, y: 0 }
        })
        window.__fakeScrollY = 0
        const ul = document.createElement('ul')
        document.body.appendChild(ul)
        hRuntime.insertFNode(ul, hRuntime.hVirtualFor(() => makeItems(10000), (item) => hRuntime.h('li', {}, [hRuntime.hText(String(item().id))]), (g) => g().id, { itemHeight: ROW, overscan: 0 }))
        await tick()
        const rows = () => [...ul.querySelectorAll('li:not([data-f-virtual-spacer])')]
        expect(rows()).toHaveLength(Math.ceil(window.innerHeight / ROW))
        window.__fakeScrollY = 1000 * ROW
        window.dispatchEvent(new Event('scroll'))
        expect(rows()[0].textContent).toBe('1001')
        delete window.__fakeScrollY
    })

    it('renders a first screenful before the list is in the document, then the right window', async () => {
        const scroller = makeScroller()
        const ul = document.createElement('ul')
        const items = signal(makeItems(10000))
        hRuntime.insertFNode(ul, hRuntime.hVirtualFor(() => items(), (item) => hRuntime.h('li', {}, [hRuntime.hText(String(item().id))]), (g) => g().id, { itemHeight: ROW, overscan: OVERSCAN }))
        const rows = () => ul.querySelectorAll('li:not([data-f-virtual-spacer])')
        expect(rows().length).toBe(Math.ceil(window.innerHeight / ROW) + OVERSCAN)
        await tick()
        scroller.appendChild(ul)
        await new Promise(r => setTimeout(r, 40))
        expect(rows().length).toBe(VIEW / ROW + OVERSCAN)
    })
})

// Generator output for `f-virtual` (generator.rs, gen_for_node), kept verbatim.
const VIRTUAL_TABLE = `import { hVirtualFor, _text, _attr, _template, _insert } from 'fusee/runtime/h.js'

const _tmpl$0 = _template("<tr><td class=\\"col-id\\"> </td><td class=\\"col-label\\"> </td></tr>")
const _tmpl$1 = _template("<table><tbody><!></tbody></table>")

export function render(_ctx, _components) {
    return [
        (() => {
        const _$r = _tmpl$1()
        const _$n1 = _$r.firstChild
        const _$n2 = _$n1.firstChild
        const _$fx = []
        _insert(_$n2, hVirtualFor(
        () => (typeof _ctx.rows === 'function' && _ctx.rows.isSignal ? _ctx.rows() : _ctx.rows),
        (row) => (() => {
        const _$r = _tmpl$0()
        const _$n1 = _$r.firstChild
        const _$n2 = _$n1.firstChild
        const _$n3 = _$n1.nextSibling
        const _$n4 = _$n3.firstChild
        const _$e1 = _text(_$n2, () => String(row.id), null)
        const _$e2 = _text(_$n4, () => String(row.label()), null)
        const _$e3 = _attr(_$r, "class", () => _ctx.isSelected(row.id) ? 'danger' : '', null)
        return { node: _$r, effects: [_$e1, _$e2, _$e3] }
    })(),
        (row) => row,
        { plainItems: true, plainKey: true, itemHeight: () => (30) }
    ), _$fx)
        return { node: _$r, effects: _$fx }
    })()
    ]
}`

function loadModule(code, runtime, exportName) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, names) => `const {${names}} = __runtime;`)
        .replace(new RegExp(`export\\s+(async\\s+)?function\\s+${exportName}`), (_, isAsync) => `${isAsync ?? ''}function ${exportName}`)
    return new Function('__runtime', `${body}\nreturn ${exportName}`)(runtime)
}

describe('f-virtual in a compiled template', () => {
    it('renders a table window with table-row spacers, and scrolls', async () => {
        const scroller = makeScroller()
        const rows = signal(makeItems(100000))
        const selectedId = signal(5)
        const isSelected = selector(selectedId)
        const host = document.createElement('div')
        hRuntime.mount(loadModule(VIRTUAL_TABLE, hRuntime, 'render'), { rows, isSelected }, {}, host)
        scroller.appendChild(host)
        await new Promise(r => setTimeout(r, 40))
        const tbody = host.querySelector('tbody')
        const trs = () => [...tbody.querySelectorAll('tr:not([data-f-virtual-spacer])')]
        expect(trs()).toHaveLength(14)
        // Spacers are table rows, so the table stays valid.
        expect([...tbody.children].filter(tr => tr.hasAttribute('data-f-virtual-spacer')).map(tr => tr.nodeName)).toEqual(['TR', 'TR'])
        expect(tbody.querySelector('tr.danger').firstChild.textContent).toBe('5')
        scrollTo(50000 * ROW)
        expect(trs()[0].firstChild.textContent).toBe(String(50000 - OVERSCAN + 1))
        expect(trs()).toHaveLength(18)
    })
})

describe('<VirtualFor> (JSX)', () => {
    it('renders the window and keys by the given key', async () => {
        const scroller = makeScroller()
        const ul = document.createElement('ul')
        scroller.appendChild(ul)
        const items = signal(makeItems(5000))
        const fnode = VirtualFor({
            each: items,
            key: (item) => item.id,
            itemHeight: ROW,
            children: (item, i) => hRuntime.h('li', {}, [hRuntime.hText(() => `${item().id}@${i}`)]),
        })
        hRuntime.insertFNode(ul, fnode)
        await tick()
        const rows = () => [...ul.querySelectorAll('li:not([data-f-virtual-spacer])')].map(li => li.textContent)
        expect(rows()[0]).toBe('1@0')
        expect(rows()).toHaveLength(14)
        scrollTo(1000 * ROW)
        expect(rows()[0]).toBe(`${1000 - OVERSCAN + 1}@${1000 - OVERSCAN}`)
    })
})

describe('f-virtual in a string template', () => {
    it('renders every row, drops the attribute and warns once', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const container = document.createElement('div')
        mountTemplate('<ul><li f-for="n in nums" :key="n" f-virtual="30">{{ n }}</li></ul>', container, { nums: signal([1, 2, 3]) }, {})
        mountTemplate('<ul><li f-for="n in nums" :key="n" f-virtual="30">{{ n }}</li></ul>', document.createElement('div'), { nums: signal([1]) }, {})
        expect(container.querySelectorAll('li')).toHaveLength(3)
        expect(container.querySelector('[f-virtual]')).toBe(null)
        expect(warn.mock.calls.filter(([m]) => String(m).includes('f-virtual')).length).toBe(1)
    })
})
