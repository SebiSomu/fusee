import { describe, it, expect, afterEach, vi } from 'vitest'
import * as hRuntime from '../core/h.js'
import { compile } from '../core/compiler/main-compiler.js'
import { mountTemplate as mountStringTemplate } from '../core/compiler.js'
import { reconcile, reconcileKeyed, longestIncreasingSubsequence } from '../core/reconcile.js'
import { signal } from '../core/signal.js'

// Issue 4: one keyed reconciler (reconcileKeyed) for compiled templates (hFor), string
// templates (processFor) and the public reconcile(), with prefix/suffix trimming, fragment
// inserts, bulk clear and LIS on the middle only.

afterEach(() => vi.restoreAllMocks())

function loadRender(code) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, n) => `const {${n}} = __runtime;`)
        .replace(/export\s+function\s+render/, 'function render')
    return new Function('__runtime', `${body}\nreturn render`)(hRuntime)
}

/** Deterministic PRNG so a failure names a reproducible seed. */
function rng(seed) {
    let a = seed >>> 0
    return () => {
        a = (a + 0x6D2B79F5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

let nextId = 1
const row = () => { const id = nextId++; return { id, label: signal(`r${id}`) } }

/** A random edit of the list: the kinds of change a real list sees. */
function mutate(list, r) {
    const int = (n) => Math.floor(r() * n)
    const l = list.slice()
    switch (int(11)) {
        case 0: return [...Array.from({ length: 1 + int(5) }, row), ...l]              // prepend
        case 1: return [...l, ...Array.from({ length: 1 + int(5) }, row)]              // append
        case 2: { l.splice(int(l.length + 1), 0, ...Array.from({ length: 1 + int(3) }, row)); return l } // insert
        case 3: { if (l.length) l.splice(int(l.length), 1 + int(3)); return l }       // remove
        case 4: { if (l.length > 1) { const [x] = l.splice(int(l.length), 1); l.splice(int(l.length + 1), 0, x) } return l } // move
        case 5: { if (l.length > 1) { const i = int(l.length), j = int(l.length); [l[i], l[j]] = [l[j], l[i]] } return l } // swap
        case 6: return l.reverse()
        case 7: { for (let i = l.length - 1; i > 0; i--) { const j = int(i + 1); [l[i], l[j]] = [l[j], l[i]] } return l } // shuffle
        case 8: return Array.from({ length: int(12) }, row)                             // replace
        case 9: return r() < 0.3 ? [] : l                                               // clear
        default: { // mixed: remove some, add some, move some
            const kept = l.filter(() => r() < 0.7)
            for (let k = 0; k < 3; k++) kept.splice(int(kept.length + 1), 0, row())
            if (kept.length > 2) { const [x] = kept.splice(0, 1); kept.push(x) }
            return kept
        }
    }
}

const TEMPLATE = '<ul><li f-for="r in rows" :key="r.id">{{ r.label() }}</li></ul>'

const paths = {
    'compiled template (hFor)': (rows) => {
        const container = document.createElement('div')
        hRuntime.mount(loadRender(compile(TEMPLATE).code), { rows }, {}, container)
        return container.querySelector('ul')
    },
    'compiled template, plain items (:key="r")': (rows) => {
        const container = document.createElement('div')
        hRuntime.mount(loadRender(compile('<ul><li f-for="r in rows" :key="r">{{ r.label() }}</li></ul>').code), { rows }, {}, container)
        return container.querySelector('ul')
    },
    'string template (processFor)': (rows) => {
        const container = document.createElement('div')
        mountStringTemplate(TEMPLATE, container, { rows }, {})
        return container.querySelector('ul')
    },
}

describe('reconcileKeyed: random edits on every list path', () => {
    for (const [name, mountList] of Object.entries(paths)) {
        it(name, () => {
            for (let seed = 1; seed <= 40; seed++) {
                const r = rng(seed)
                let list = Array.from({ length: Math.floor(r() * 8) }, row)
                const rows = signal(list)
                const ul = mountList(rows)
                let nodeOf = new Map()
                for (let step = 0; step < 30; step++) {
                    const where = `seed ${seed}, step ${step}`
                    const items = [...ul.children]
                    expect(items.map(li => li.textContent), where).toEqual(list.map(x => x.label()))
                    // Rows whose key survived keep their DOM node.
                    const now = new Map(list.map((x, i) => [x.id, items[i]]))
                    for (const [id, node] of now) if (nodeOf.has(id)) expect(node, `${where}: row ${id} was rebuilt`).toBe(nodeOf.get(id))
                    // Removed rows are disposed: writing their label no longer reaches the DOM.
                    for (const [id, node] of nodeOf) {
                        if (now.has(id)) continue
                        expect(node.isConnected || node.parentNode === ul, `${where}: removed row ${id} still in the list`).toBe(false)
                    }
                    nodeOf = now
                    const before = list
                    list = mutate(list, r)
                    rows(list)
                    for (const x of before) if (!list.includes(x)) {
                        const old = x.label()
                        x.label(old + '!')
                        const stale = [...ul.children].find(li => li.textContent === old + '!')
                        expect(stale, `${where}: removed row ${x.id} still updates`).toBe(undefined)
                    }
                }
            }
        }, 30000)
    }

    it('public reconcile()', () => {
        for (let seed = 1; seed <= 40; seed++) {
            const r = rng(seed)
            const container = document.createElement('ul')
            let list = Array.from({ length: Math.floor(r() * 8) }, row)
            const create = (x) => { const li = document.createElement('li'); li.textContent = String(x.id); return li }
            reconcile(container, [], list, x => x.id, create)
            let nodeOf = new Map([...container.children].map(n => [n.textContent, n]))
            for (let step = 0; step < 30; step++) {
                list = mutate(list, r)
                reconcile(container, null, list, x => x.id, create)
                const ids = [...container.children].map(n => n.textContent)
                expect(ids, `seed ${seed}, step ${step}`).toEqual(list.map(x => String(x.id)))
                for (const n of container.children) if (nodeOf.has(n.textContent)) expect(n).toBe(nodeOf.get(n.textContent))
                nodeOf = new Map([...container.children].map(n => [n.textContent, n]))
            }
        }
    }, 30000)
})

describe('reconcileKeyed: fast paths do the minimum DOM work', () => {
    /** Mounts the compiled list and counts DOM operations on its parent. */
    function setup(n) {
        const rows = signal(Array.from({ length: n }, row))
        const container = document.createElement('div')
        hRuntime.mount(loadRender(compile(TEMPLATE).code), { rows }, {}, container)
        const ul = container.querySelector('ul')
        const counts = { insert: 0, remove: 0, clear: 0 }
        const insertBefore = ul.insertBefore.bind(ul)
        const removeChild = ul.removeChild.bind(ul)
        ul.insertBefore = (a, b) => { counts.insert++; return insertBefore(a, b) }
        ul.removeChild = (a) => { counts.remove++; return removeChild(a) }
        const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
        Object.defineProperty(ul, 'textContent', { get() { return desc.get.call(this) }, set(v) { counts.clear++; desc.set.call(this, v) } })
        const reset = () => { counts.insert = counts.remove = counts.clear = 0 }
        return { rows, ul, counts, reset }
    }
    const texts = (ul) => [...ul.children].map(li => li.textContent)

    it('empty -> N: one insert (a fragment)', () => {
        const { rows, ul, counts } = setup(0)
        rows(Array.from({ length: 200 }, row))
        expect(ul.children.length).toBe(200)
        expect(counts).toEqual({ insert: 1, remove: 0, clear: 0 })
    })

    it('append: one insert; prepend: one insert', () => {
        const { rows, ul, counts, reset } = setup(100)
        rows([...rows(), ...Array.from({ length: 50 }, row)])
        expect(counts).toEqual({ insert: 1, remove: 0, clear: 0 })
        reset()
        const front = Array.from({ length: 5 }, row)
        rows([...front, ...rows()])
        expect(counts).toEqual({ insert: 1, remove: 0, clear: 0 })
        expect(texts(ul).slice(0, 5)).toEqual(front.map(x => x.label()))
    })

    it('remove one row: one removal, no inserts', () => {
        const { rows, counts } = setup(1000)
        const l = rows().slice(); l.splice(500, 1); rows(l)
        expect(counts).toEqual({ insert: 0, remove: 1, clear: 0 })
    })

    it('insert one row in the middle: one insert', () => {
        const { rows, ul, counts } = setup(1000)
        const l = rows().slice(); const x = row(); l.splice(300, 0, x); rows(l)
        expect(counts).toEqual({ insert: 1, remove: 0, clear: 0 })
        expect(ul.children[300].textContent).toBe(x.label())
    })

    it('swap two rows: two moves', () => {
        const { rows, ul, counts } = setup(1000)
        const l = rows().slice(); [l[1], l[998]] = [l[998], l[1]]; rows(l)
        expect(counts).toEqual({ insert: 2, remove: 0, clear: 0 })
        expect(texts(ul)).toEqual(l.map(x => x.label()))
    })

    it('replace every row: one bulk clear and one insert', () => {
        const { rows, ul, counts } = setup(1000)
        rows(Array.from({ length: 1000 }, row))
        expect(counts.remove).toBe(0)
        expect(counts.clear).toBe(1)
        expect(counts.insert).toBe(1)
        expect(ul.children.length).toBe(1000)
    })

    it('clear: one bulk clear', () => {
        const { rows, ul, counts } = setup(1000)
        rows([])
        expect(counts.remove).toBe(0)
        expect(counts.clear).toBe(1)
        expect(ul.children.length).toBe(0)
    })

    it('reverse: moves all but one row (the longest increasing subsequence stays)', () => {
        const { rows, ul, counts } = setup(100)
        rows(rows().slice().reverse())
        expect(counts.insert).toBe(99)
        expect(texts(ul)).toEqual(rows().map(x => x.label()))
    })

    it('move one row far: one move', () => {
        const { rows, counts } = setup(1000)
        const l = rows().slice(); const [x] = l.splice(10, 1); l.splice(900, 0, x); rows(l)
        expect(counts).toEqual({ insert: 1, remove: 0, clear: 0 })
    })
})

describe('reconcileKeyed: details', () => {
    it('removes every old row that shares a duplicate key instead of leaking it', () => {
        const parent = document.createElement('ul')
        const disposed = []
        const ops = {
            create: (item) => { const node = document.createElement('li'); node.textContent = item; return { node, item } },
            update: (e, item) => { e.item = item },
            insert: (p, e, ref) => p.insertBefore(e.node, ref),
            remove: (e) => { e.node.remove(); disposed.push(e.item) },
            node: (e) => e.node,
        }
        let entries = reconcileKeyed(parent, null, [], [], ['a', 'b', 'b', 'c'], ['a', 'b', 'b', 'c'], ops)
        entries = reconcileKeyed(parent, null, entries, ['a', 'b', 'b', 'c'], ['c', 'b', 'x'], ['c', 'b', 'x'], ops)
        expect([...parent.children].map(n => n.textContent)).toEqual(['c', 'b', 'x'])
        expect(entries.length).toBe(3)
        expect(parent.children.length).toBe(3)
        expect(disposed.sort()).toEqual(['a', 'b'])
    })

    it('longestIncreasingSubsequence matches a brute force on random arrays', () => {
        const r = rng(7)
        for (let t = 0; t < 300; t++) {
            const n = Math.floor(r() * 12)
            const arr = Int32Array.from({ length: n }, () => (r() < 0.2 ? 0 : 1 + Math.floor(r() * 20)))
            const seq = longestIncreasingSubsequence(arr)
            for (let i = 1; i < seq.length; i++) {
                expect(seq[i]).toBeGreaterThan(seq[i - 1])
                expect(arr[seq[i]]).toBeGreaterThan(arr[seq[i - 1]])
            }
            for (const i of seq) expect(arr[i]).not.toBe(0)
            // Brute force: best length by DP.
            const best = new Array(n).fill(0)
            let max = 0
            for (let i = 0; i < n; i++) {
                if (arr[i] === 0) continue
                best[i] = 1
                for (let j = 0; j < i; j++) if (arr[j] !== 0 && arr[j] < arr[i]) best[i] = Math.max(best[i], best[j] + 1)
                max = Math.max(max, best[i])
            }
            expect(seq.length).toBe(max)
        }
    })
})

describe('hFor: rows always get their current item', () => {
    it('updates a row whose item changed in an array mutated in place', () => {
        const a = { id: 1, label: signal('a') }
        const list = [a]
        const rows = signal(list)
        const tick = signal(0)
        const container = document.createElement('div')
        const render = loadRender(compile('<ul><li f-for="r in rowsOf(tick())" :key="r.id">{{ r.label() }}</li></ul>').code)
        hRuntime.mount(render, { rowsOf: (t) => rows(), tick }, {}, container)
        expect(container.textContent).toBe('a')
        // Same array object, same key, new item; the list re-runs because of `tick`.
        list[0] = { id: 1, label: signal('b') }
        tick(1)
        expect(container.textContent).toBe('b')
    })
})
