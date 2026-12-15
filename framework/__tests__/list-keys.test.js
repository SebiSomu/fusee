import { describe, it, expect } from 'vitest'
import * as hRuntime from '../core/h.js'
import { signal } from '../core/signal.js'

// Weak area 4 of PERFORMANCE_PLAN_2: a list change no longer computes every key.
// The compiler passes a key that is a property path of the item (`:key="row.id"`) as a
// function of the plain item (hFor's plainKey), and an item that is the same object as in the
// last list keeps its key without a call.

function loadModule(code, runtime, exportName) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, names) => `const {${names}} = __runtime;`)
        .replace(new RegExp(`export\\s+(async\\s+)?function\\s+${exportName}`), (_, isAsync) => `${isAsync ?? ''}function ${exportName}`)
    return new Function('__runtime', `${body}\nreturn ${exportName}`)(runtime)
}

const make = (from, n) => Array.from({ length: n }, (_, i) => ({ id: from + i }))

/** A list of <p>id</p> rows whose key function counts its calls. */
function mountList(initial, { plainItems = false, plainKey = true, key = (item) => item.id } = {}) {
    const items = signal(initial)
    let calls = 0
    const keyFn = plainKey
        ? (item, i) => { calls++; return key(item, i) }
        : (getter, i) => { calls++; return key(getter(), i) }
    const host = document.createElement('div')
    const list = hRuntime.hFor(
        () => items(),
        (item) => hRuntime.h('p', {}, [hRuntime.hText(() => String((typeof item === 'function' ? item() : item).id))]),
        keyFn,
        plainItems,
        plainKey
    )
    hRuntime.insertFNode(host, list)
    return {
        items,
        ids: () => [...host.querySelectorAll('p')].map(p => Number(p.textContent)),
        nodes: () => [...host.querySelectorAll('p')],
        calls: () => { const c = calls; calls = 0; return c },
    }
}

describe('keys of a plain key function', () => {
    for (const plainItems of [false, true]) {
        const label = plainItems ? 'plain items' : 'item signals'

        it(`computes only the keys of items it has not seen (${label})`, () => {
            const l = mountList(make(1, 1000), { plainItems, key: plainItems ? (item) => item : (item) => item.id })
            expect(l.calls()).toBe(1000)

            // Swap rows 2 and 999.
            const swapped = l.items().slice()
            ;[swapped[1], swapped[998]] = [swapped[998], swapped[1]]
            const before = l.nodes()
            l.items(swapped)
            expect(l.calls()).toBe(2)
            expect(l.ids().slice(0, 3)).toEqual([1, 999, 3])
            expect(l.nodes()[1]).toBe(before[998])

            // Remove one row: nothing to compute.
            l.items(l.items().filter((_, i) => i !== 5))
            expect(l.calls()).toBe(0)
            expect(l.ids()).toHaveLength(999)

            // Insert one in the middle and append ten.
            const withInsert = l.items().slice()
            withInsert.splice(500, 0, { id: 5000 })
            l.items(withInsert)
            expect(l.calls()).toBe(1)
            l.items([...l.items(), ...make(6000, 10)])
            expect(l.calls()).toBe(10)
            expect(l.ids()[500]).toBe(5000)
            expect(l.ids().slice(-2)).toEqual([6008, 6009])

            // Replace all.
            l.items(make(9000, 1000))
            expect(l.calls()).toBe(1000)
            expect(l.ids()[0]).toBe(9000)
        })
    }

    it('computes every key again for an array changed in place', () => {
        // The source returns the same array after changing it: its old items are gone.
        const arr = make(1, 5)
        const version = signal(0)
        let calls = 0
        const host = document.createElement('div')
        hRuntime.insertFNode(host, hRuntime.hFor(
            () => { version(); return arr },
            (item) => hRuntime.h('p', {}, [hRuntime.hText(String(item().id))]),
            (item) => { calls++; return item.id },
            false,
            true
        ))
        const ids = () => [...host.querySelectorAll('p')].map(p => Number(p.textContent))
        calls = 0
        arr.push({ id: 6 })
        version(1)
        expect(calls).toBe(6)
        expect(ids()).toEqual([1, 2, 3, 4, 5, 6])
        calls = 0
        arr.reverse()
        version(2)
        expect(calls).toBe(6)
        expect(ids()).toEqual([6, 5, 4, 3, 2, 1])
    })

    it('reuses keys after the array helpers, which make a new array', () => {
        const l = mountList(make(1, 5))
        l.calls()
        l.items.push({ id: 6 })
        expect(l.calls()).toBe(1)
        l.items.splice(1, 1)
        expect(l.calls()).toBe(0)
        expect(l.ids()).toEqual([1, 3, 4, 5, 6])
    })

    it('does not reuse keys that fell back to the position, and keeps the rows right', () => {
        const l = mountList([{ id: 1 }, {}, { id: 3 }])
        expect(l.calls()).toBe(3)
        const [a, b, c] = l.items()
        l.items([b, a, c])
        // The last list had a key by position: every key is computed.
        expect(l.calls()).toBe(3)
        expect(l.ids()).toEqual([NaN, 1, 3])
        l.items([a, c])
        expect(l.calls()).toBe(2)
        expect(l.ids()).toEqual([1, 3])
        // No key by position any more: reuse is back.
        l.items([c, a])
        expect(l.calls()).toBe(2)
        l.items([c, a, { id: 4 }])
        expect(l.calls()).toBe(1)
    })

    it('picks up a new object with the same key (item signals)', () => {
        const l = mountList(make(1, 3))
        l.calls()
        const first = l.nodes()[0]
        const next = l.items().slice()
        next[0] = { id: 1 }
        l.items(next)
        expect(l.calls()).toBe(1)
        expect(l.nodes()[0]).toBe(first)
    })
})

describe('keys of an accessor key function (older compiled code, JSX <For>)', () => {
    it('are all computed on every change, as before', () => {
        const l = mountList(make(1, 100), { plainKey: false })
        expect(l.calls()).toBe(100)
        const swapped = l.items().slice()
        ;[swapped[1], swapped[98]] = [swapped[98], swapped[1]]
        l.items(swapped)
        expect(l.calls()).toBe(100)
        expect(l.ids().slice(0, 3)).toEqual([1, 99, 3])
    })
})

// Generator output for `:key="row.id"` (generator.rs, gen_for_node), kept verbatim so the
// runtime is tested against it whichever compiler build the suite runs with.
const ROW_BY_ID = `import { h, hText, createComponent, _effect, _batch, hFor, _text, _attr, _template, _insert } from 'fusee/runtime/h.js'

const _tmpl$0 = _template("<tr><td> </td><td> </td></tr>")
const _tmpl$1 = _template("<table><tbody><!></tbody></table>")

export function render(_ctx, _components) {
    return [
        (() => {
        const _$r = _tmpl$1()
        const _$n1 = _$r.firstChild
        const _$n2 = _$n1.firstChild
        const _$fx = []
        _insert(_$n2, hFor(
        () => (typeof _ctx.rows === 'function' && _ctx.rows.isSignal ? _ctx.rows() : _ctx.rows),
        (row) => (() => {
        const _$r = _tmpl$0()
        const _$n1 = _$r.firstChild
        const _$n2 = _$n1.firstChild
        const _$n3 = _$n1.nextSibling
        const _$n4 = _$n3.firstChild
        _text(_$n2, String(row().id), null)
        const _$e1 = _text(_$n4, () => String(row().label), null)
        const _$e2 = _attr(_$r, "class", () => _ctx.sel() === row().id ? 'on' : '', null)
        return { node: _$r, effects: [_$e1, _$e2] }
    })(),
        (row) => row.id,
        false,
        true
    ), _$fx)
        return { node: _$r, effects: _$fx }
    })()
    ]
}`

describe('compiled `:key="row.id"` with a plain key function', () => {
    it('renders, reorders, removes, and shows a new object for a kept id', () => {
        const rows = signal(make(1, 5).map(r => ({ ...r, label: `row ${r.id}` })))
        const sel = signal(2)
        const container = document.createElement('div')
        hRuntime.mount(loadModule(ROW_BY_ID, hRuntime, 'render'), { rows, sel }, {}, container)
        const text = () => [...container.querySelectorAll('tr')].map(tr => tr.textContent)
        expect(text()).toEqual(['1row 1', '2row 2', '3row 3', '4row 4', '5row 5'])
        expect(container.querySelectorAll('tr.on')).toHaveLength(1)

        const list = rows().slice()
        ;[list[0], list[4]] = [list[4], list[0]]
        rows(list)
        expect(text()).toEqual(['5row 5', '2row 2', '3row 3', '4row 4', '1row 1'])

        rows(rows().filter(r => r.id !== 3))
        expect(text()).toEqual(['5row 5', '2row 2', '4row 4', '1row 1'])

        const kept = container.querySelectorAll('tr')[1]
        rows(rows().map(r => (r.id === 2 ? { id: 2, label: 'renamed' } : r)))
        expect(container.querySelectorAll('tr')[1]).toBe(kept)
        expect(kept.textContent).toBe('2renamed')
        sel(4)
        expect([...container.querySelectorAll('tr.on')].map(tr => tr.firstChild.textContent)).toEqual(['4'])
    })
})
