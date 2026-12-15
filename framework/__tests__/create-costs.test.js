import { describe, it, expect, vi, afterEach } from 'vitest'
import * as hRuntime from '../core/h.js'
import { signal, computed, effect, batch, disposeEffect } from '../core/signal.js'

// Weak area 5 of PERFORMANCE_PLAN_2: small costs when creating rows.
// 1. A class binding remembers the class it last wrote and writes the DOM only when it
//    changes; a template node starts with no class, so a first value of '' writes nothing.
// 2. An effect that has no sources when it runs (its first run) skips marking sources as
//    unread before, and dropping unread ones after.

afterEach(() => vi.restoreAllMocks())

function loadModule(code, runtime, exportName) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, names) => `const {${names}} = __runtime;`)
        .replace(new RegExp(`export\\s+(async\\s+)?function\\s+${exportName}`), (_, isAsync) => `${isAsync ?? ''}function ${exportName}`)
    return new Function('__runtime', `${body}\nreturn ${exportName}`)(runtime)
}

/** Counts class removals, and class attribute changes seen by a MutationObserver. */
function watchClass(root) {
    const removals = vi.spyOn(Element.prototype, 'removeAttribute')
    const changes = []
    const observer = new MutationObserver(list => changes.push(...list.filter(m => m.attributeName === 'class')))
    observer.observe(root, { attributes: true, subtree: true })
    return {
        removals: () => removals.mock.calls.filter(([name]) => name === 'class').length,
        changes: async () => { await Promise.resolve(); const n = changes.length; changes.length = 0; return n },
        stop: () => observer.disconnect(),
    }
}

// The generator's row shape for `:class` on a template node (_attr with a getter).
const ROWS = `import { hFor, _attr, _text, _template, _insert } from 'fusee/runtime/h.js'
const _tmpl$0 = _template("<li> </li>")
const _tmpl$1 = _template("<ul><!></ul>")
export function render(_ctx) {
    return [(() => {
        const _$r = _tmpl$1()
        const _$n1 = _$r.firstChild
        const _$fx = []
        _insert(_$n1, hFor(() => _ctx.rows(), (row) => (() => {
            const _$r = _tmpl$0()
            const _$n1 = _$r.firstChild
            _text(_$n1, String(row.id), null)
            const _$e1 = _attr(_$r, "class", () => _ctx.selected() === row.id ? 'on' : '', null)
            return { node: _$r, effects: [_$e1] }
        })(), (row) => row, true), _$fx)
        return { node: _$r, effects: _$fx }
    })()]
}`

describe('class bindings write only when the class changes', () => {
    it('creates rows with an empty class without touching the attribute', async () => {
        const rows = signal([])
        const selected = signal(null)
        const host = document.createElement('div')
        hRuntime.mount(loadModule(ROWS, hRuntime, 'render'), { rows, selected }, {}, host)
        const w = watchClass(host)

        rows(Array.from({ length: 50 }, (_, i) => ({ id: i + 1 })))
        expect(w.removals()).toBe(0)
        expect(host.querySelectorAll('li[class]')).toHaveLength(0)

        selected(3)
        expect(await w.changes()).toBe(1)
        expect([...host.querySelectorAll('li.on')].map(li => li.textContent)).toEqual(['3'])
        selected(4)
        expect(await w.changes()).toBe(2)
        expect(host.querySelectorAll('li')[2].hasAttribute('class')).toBe(false)
        w.stop()
    })

    it('skips a re-run that resolves to the same class', async () => {
        const n = signal(1)
        const el = document.createElement('p')
        const host = document.createElement('div')
        host.appendChild(el)
        const w = watchClass(host)
        const binding = hRuntime._attr(el, 'class', () => (n() > 0 ? { big: true, red: n() > 5 } : ['x', null]), null)
        expect(el.className).toBe('big')
        expect(await w.changes()).toBe(1)
        n(2)
        n(3)
        expect(await w.changes()).toBe(0)
        n(6)
        expect(el.className).toBe('big red')
        n(-1)
        expect(el.className).toBe('x')
        expect(await w.changes()).toBe(2)
        disposeEffect(binding)
        w.stop()
    })

    it('removes the class when the value becomes empty', () => {
        const on = signal(true)
        const el = document.createElement('p')
        hRuntime._attr(el, 'class', () => (on() ? 'a' : ''), null)
        expect(el.getAttribute('class')).toBe('a')
        on(false)
        expect(el.hasAttribute('class')).toBe(false)
        on(true)
        expect(el.getAttribute('class')).toBe('a')
    })

    it('in h(), where the class is not known, writes on the first run as before', () => {
        const w = watchClass(document.createElement('div'))
        const cls = signal('')
        const { node } = hRuntime.h('div', { class: () => cls() })
        expect(w.removals()).toBe(1)
        expect(node.hasAttribute('class')).toBe(false)
        cls('a')
        expect(node.className).toBe('a')
        w.stop()
    })

    it('leaves a class added from outside when its own value did not change', () => {
        const s = signal(1)
        const el = document.createElement('p')
        hRuntime._attr(el, 'class', () => (s() ? 'a' : 'b'), null)
        el.classList.add('external')
        s(2)
        expect(el.className).toBe('a external')
        s(0)
        expect(el.className).toBe('b')
    })
})

describe('effects on their first run', () => {
    it('subscribe once to a signal read several times', () => {
        const s = signal(1)
        let runs = 0
        effect(() => { s(); s(); s(); runs++ })
        s(2)
        expect(runs).toBe(2)
    })

    it('keep the sources of later runs right', () => {
        const flag = signal(true)
        const a = signal('a')
        const b = signal('b')
        let seen = []
        effect(() => { seen.push(flag() ? a() : b()) })
        flag(false)
        seen = []
        a('a2')
        expect(seen).toEqual([])
        b('b2')
        expect(seen).toEqual(['b2'])
    })

    it('stay right when a nested effect reads the same signal during the first run', () => {
        const s = signal(1)
        let outer = 0
        let other = 0
        effect(() => {
            s()
            effect(() => { s() })
            s()
            outer++
        })
        effect(() => { s(); other++ })
        s(2)
        // One link from the outer effect despite three reads around a nested reader.
        expect(outer).toBe(2)
        expect(other).toBe(2)
    })

    it('read computeds and stay subscribed to them', () => {
        const s = signal(2)
        const double = computed(() => s() * 2)
        let value
        effect(() => { value = double() + double() })
        expect(value).toBe(8)
        batch(() => s(5))
        expect(value).toBe(20)
    })

    it('leave signals usable by other effects after a first run that throws', () => {
        const s = signal(1)
        let first = true
        expect(() => effect(() => {
            s()
            if (first) { first = false; throw new Error('boom') }
        })).toThrow('boom')
        let value
        effect(() => { value = s() })
        s(2)
        expect(value).toBe(2)
    })
})
