import { describe, it, expect } from 'vitest'
import * as hRuntime from '../core/h.js'
import { compile } from '../core/compiler/main-compiler.js'
import { signal, selector, effect, batch, onCleanup } from '../core/signal.js'
import v8 from 'node:v8'
import vm from 'node:vm'

// Weak area 3 of PERFORMANCE_PLAN_2: clearing and replacing a list.
// - _clearRows makes one pass over the rows and builds no array of their fnodes.
// - selector() marks a key idle when its last reader leaves instead of deleting it from its
//   map at once, and drops idle keys together later (all at once after a clear).

function loadRender(code) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, n) => `const {${n}} = __runtime;`)
        .replace(/export\s+function\s+render/, 'function render')
    return new Function('__runtime', `${body}\nreturn render`)(hRuntime)
}

let nextId = 1
const makeRows = (n, from = null) => Array.from({ length: n }, (_, i) => {
    const id = from === null ? nextId++ : from + i
    return { id, label: signal(`row ${id}`) }
})

function mountTable(template, ctx) {
    const container = document.createElement('div')
    hRuntime.mount(loadRender(compile(template, { templates: true }).code), ctx, {}, container)
    return container
}

const TABLE = `<table><tbody><tr f-for="row in rows" :key="row" :class="_ctx.isSelected(row.id) ? 'danger' : ''"><td>{{ row.id }}</td><td>{{ row.label() }}</td></tr></tbody></table>`

describe('selector() keys across clear and replace', () => {
    function setup() {
        const rows = signal([])
        const selectedId = signal(null)
        const isSelected = selector(selectedId)
        const container = mountTable(TABLE, { rows, isSelected })
        const selected = () => [...container.querySelectorAll('tr.danger')].map(tr => Number(tr.firstChild.textContent))
        return { rows, selectedId, isSelected, container, selected }
    }

    it('selects in a new list after a clear, with new ids and with the same ids again', () => {
        const { rows, selectedId, selected } = setup()
        rows(makeRows(100, 1))
        selectedId(5)
        expect(selected()).toEqual([5])

        rows([])
        selectedId(7)
        rows(makeRows(100, 1001))
        expect(selected()).toEqual([])
        selectedId(1050)
        expect(selected()).toEqual([1050])

        rows([])
        rows(makeRows(100, 1))
        selectedId(5)
        expect(selected()).toEqual([5])
        selectedId(6)
        expect(selected()).toEqual([6])
    })

    it('gives an idle key read again the current value, after the selection moved meanwhile', () => {
        const selectedId = signal(1)
        const isSelected = selector(selectedId)
        let value
        const stop = effect(() => { value = isSelected(1) })
        // A second key keeps the map from being all idle, so key 1 is not dropped.
        effect(() => isSelected(2))
        effect(() => isSelected(3))
        stop()
        selectedId(2)
        selectedId(1)
        selectedId(3)
        effect(() => { value = isSelected(1) })
        expect(value).toBe(false)
        selectedId(1)
        expect(value).toBe(true)
    })

    it('keeps working when most rows are removed one change at a time', () => {
        const { rows, selectedId, selected } = setup()
        rows(makeRows(50, 1))
        // Remove 40 of 50 rows, ten at a time: more than half the keys go idle.
        for (let k = 0; k < 4; k++) rows(rows().slice(10))
        expect(rows().map(r => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => 41 + i))
        selectedId(45)
        expect(selected()).toEqual([45])
        // A removed id comes back as a new row.
        rows([...rows(), ...makeRows(1, 3)])
        selectedId(3)
        expect(selected()).toEqual([3])
        selectedId(50)
        expect(selected()).toEqual([50])
    })

    it('answers right with a custom equals when keys went idle', () => {
        const chosen = signal([1])
        const isChosen = selector(chosen, (key, list) => list.includes(key))
        const seen = {}
        const stops = [1, 2, 3, 4].map(k => effect(() => { seen[k] = isChosen(k) }))
        stops[0](); stops[1](); stops[2]()
        chosen([2, 4])
        expect(seen[4]).toBe(true)
        effect(() => { seen[2] = isChosen(2) })
        expect(seen[2]).toBe(true)
        chosen([1])
        expect(seen).toMatchObject({ 2: false, 4: false })
    })

    it('stops updating after dispose(), idle keys included', () => {
        const selectedId = signal(1)
        const isSelected = selector(selectedId)
        let value
        const stop = effect(() => isSelected(2))
        stop()
        effect(() => { value = isSelected(2) })
        isSelected.dispose()
        selectedId(2)
        expect(value).toBe(false)
    })
})

describe('clearing rows', () => {
    it('empties a parent that holds only the list in one go, and the list still works', () => {
        const rows = signal(makeRows(20, 1))
        const isSelected = selector(signal(null))
        const container = mountTable(TABLE, { rows, isSelected })
        const tbody = container.querySelector('tbody')
        const old = rows()
        const firstTr = tbody.querySelector('tr')

        rows([])
        expect(tbody.querySelectorAll('tr')).toHaveLength(0)
        // The anchor comment stays, so the list renders again in place.
        expect([...tbody.childNodes].some(n => n.nodeType === 8)).toBe(true)
        // Old rows' bindings are disposed: their signals no longer reach the removed nodes.
        old[0].label('after clear')
        expect(firstTr.textContent).toBe('1row 1')

        rows(makeRows(3, 100))
        expect([...tbody.querySelectorAll('tr')].map(tr => tr.firstChild.textContent)).toEqual(['100', '101', '102'])
    })

    it('keeps other elements of the parent, in order, and removes only the rows', () => {
        const rows = signal(makeRows(5, 1))
        const container = mountTable(
            `<ul><li class="head">head</li><li f-for="row in rows" :key="row">{{ row.label() }}</li><li class="foot">foot</li></ul>`,
            { rows }
        )
        const ul = container.querySelector('ul')
        const old = rows()
        rows([])
        expect([...ul.children].map(li => li.className)).toEqual(['head', 'foot'])
        old[2].label('x')
        rows(makeRows(2, 10))
        expect([...ul.children].map(li => li.textContent)).toEqual(['head', 'row 10', 'row 11', 'foot'])
    })

    it('removes rows that are not elements one by one', () => {
        const items = signal(['a', 'b', 'c'])
        const host = document.createElement('div')
        const list = hRuntime.hFor(() => items(), (item) => hRuntime.hText(() => item()), (item) => item())
        hRuntime.insertFNode(host, list)
        expect(host.textContent).toBe('abc')
        items([])
        expect(host.textContent).toBe('')
        items(['d'])
        expect(host.textContent).toBe('d')
    })

    it('runs the onCleanup callbacks of every row, on clear and on replace', () => {
        const cleaned = []
        const items = signal([1, 2, 3])
        const host = document.createElement('div')
        const list = hRuntime.hFor(
            () => items(),
            (item) => {
                const id = item()
                onCleanup(() => cleaned.push(id))
                return hRuntime.h('p', {}, [hRuntime.hText(String(id))])
            },
            (item) => item()
        )
        hRuntime.insertFNode(host, list)
        items([4, 5])
        expect(cleaned.sort()).toEqual([1, 2, 3])
        expect([...host.querySelectorAll('p')].map(p => p.textContent)).toEqual(['4', '5'])
        items([])
        expect(cleaned.sort()).toEqual([1, 2, 3, 4, 5])
    })

    it('replaces every row: old bindings disposed, new rows bound', () => {
        const rows = signal(makeRows(10, 1))
        const isSelected = selector(signal(null))
        const container = mountTable(TABLE, { rows, isSelected })
        const old = rows()
        const oldTr = container.querySelector('tr')
        const fresh = makeRows(10, 500)
        rows(fresh)
        old[0].label('stale')
        expect(oldTr.textContent).toBe('1row 1')
        batch(() => fresh[0].label('new'))
        expect(container.querySelector('tr').textContent).toBe('500new')
        expect(container.querySelectorAll('tr')).toHaveLength(10)
    })
})

// When the last key in use goes idle (a list was cleared), selector() drops its key map at
// once, instead of keeping every idle key until the selector is used again. The map is
// internal, so these tests watch the keys themselves: object keys held only by the selector
// must be collectable after a clear.
describe('selector() keeps no keys after a clear', () => {
    let gc
    try {
        // Lets a test force a collection without --expose-gc on the command line.
        v8.setFlagsFromString('--expose_gc')
        gc = vm.runInNewContext('gc')
    } catch {
        gc = null
    }
    // A WeakRef's target stays alive until the current job ends, so wait a task first.
    const collect = async () => {
        await new Promise(r => setTimeout(r, 0))
        gc()
        await new Promise(r => setTimeout(r, 0))
        gc()
    }

    it('can force a collection here', () => {
        expect(typeof gc).toBe('function')
    })

    it('lets keys go once every reader is gone (effects)', async () => {
        const isSelected = selector(signal(null))
        let keys = Array.from({ length: 50 }, (_, i) => ({ id: i }))
        const refs = keys.map(k => new WeakRef(k))
        let stops = keys.map(k => effect(() => { isSelected(k) }))
        stops.forEach(stop => stop())
        stops = null
        keys = null
        await collect()
        expect(refs.filter(r => r.deref() !== undefined).length).toBe(0)
        // The selector still works afterwards.
        const key = { id: 'x' }
        let seen
        const stop = effect(() => { seen = isSelected(key) })
        expect(seen).toBe(false)
        stop()
    })

    it('keeps keys that still have a reader', async () => {
        const selectedId = signal(null)
        const isSelected = selector(selectedId)
        const kept = { id: 'kept' }
        let keys = Array.from({ length: 10 }, (_, i) => ({ id: i }))
        const stops = keys.map(k => effect(() => { isSelected(k) }))
        let seen
        effect(() => { seen = isSelected(kept) })
        stops.forEach(stop => stop())
        keys = null
        await collect()
        // `kept` still has its reader, so its key node is still updated.
        selectedId(kept)
        expect(seen).toBe(true)
        selectedId(null)
        expect(seen).toBe(false)
    })

    it('lets row keys go after a compiled list is cleared', async () => {
        const rows = signal([])
        const isSelected = selector(signal(null))
        const ROW_KEYS = `<table><tbody><tr f-for="row in rows" :key="row" :class="_ctx.isSelected(row) ? 'danger' : ''"><td>{{ row.id }}</td></tr></tbody></table>`
        const container = mountTable(ROW_KEYS, { rows, isSelected })
        let list = makeRows(100, 1)
        const refs = list.map(r => new WeakRef(r))
        rows(list)
        expect(container.querySelectorAll('tr').length).toBe(100)
        list = null
        rows([])
        expect(container.querySelectorAll('tr').length).toBe(0)
        await collect()
        expect(refs.filter(r => r.deref() !== undefined).length).toBe(0)
    })
})
