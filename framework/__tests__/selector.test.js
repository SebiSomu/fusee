import { describe, it, expect } from 'vitest'
import * as hRuntime from '../core/h.js'
import { compile } from '../core/compiler/main-compiler.js'
import { signal, computed, effect, batch, selector } from '../core/signal.js'
import * as publicApi from '../index.js'
import { FuseePreset } from '../auto-import-preset.js'

// Issue 7: selector(source) gives isSelected(key); each reader subscribes to its own key, so a
// change re-runs only the readers of the old and the new key.

function loadRender(code) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, n) => `const {${n}} = __runtime;`)
        .replace(/export\s+function\s+render/, 'function render')
    return new Function('__runtime', `${body}\nreturn render`)(hRuntime)
}

describe('selector()', () => {
    it('re-runs only the readers of the old and the new key', () => {
        const selected = signal(1)
        const isSelected = selector(selected)
        const runs = new Array(1000).fill(0)
        const state = new Array(1000).fill(false)
        for (let i = 0; i < 1000; i++) effect(() => { state[i] = isSelected(i); runs[i]++ })
        expect(state.filter(Boolean)).toEqual([true])
        expect(state[1]).toBe(true)

        runs.fill(0)
        selected(500)
        expect(state[1]).toBe(false)
        expect(state[500]).toBe(true)
        expect(runs.reduce((a, b) => a + b, 0)).toBe(2)
        expect([runs[1], runs[500]]).toEqual([1, 1])

        runs.fill(0)
        selected(500)
        expect(runs.reduce((a, b) => a + b, 0)).toBe(0)
        selected(null)
        expect(state.some(Boolean)).toBe(false)
        expect(runs.reduce((a, b) => a + b, 0)).toBe(1)
    })

    it('updates just two class bindings of a compiled 1,000-row list per selection', async () => {
        const rows = signal(Array.from({ length: 1000 }, (_, i) => ({ id: i })))
        const selected = signal(null)
        const isSelected = selector(selected)
        const container = document.createElement('div')
        const render = loadRender(compile('<ul><li f-for="r in rows" :key="r.id" :class="_ctx.isSelected(r().id) ? _ctx.danger : \'\'">{{ r.id }}</li></ul>').code)
        hRuntime.mount(render, { rows, isSelected, danger: 'danger' }, {}, container)
        const writes = []
        const observer = new MutationObserver(list => writes.push(...list.filter(m => m.attributeName === 'class')))
        observer.observe(container, { attributes: true, subtree: true })

        selected(10)
        await Promise.resolve()
        expect(writes.length).toBe(1)
        selected(20)
        await Promise.resolve()
        expect(writes.length).toBe(3)
        observer.disconnect()
        expect([...container.querySelectorAll('li.danger')].map(li => li.textContent)).toEqual(['20'])
    })

    it('supports a custom equals (multi-select), checking every key in use', () => {
        const chosen = signal(['a'])
        const isChosen = selector(chosen, (key, list) => list.includes(key))
        const seen = {}
        for (const k of ['a', 'b', 'c']) effect(() => { seen[k] = isChosen(k) })
        expect(seen).toEqual({ a: true, b: false, c: false })
        chosen(['b', 'c'])
        expect(seen).toEqual({ a: false, b: true, c: true })
    })

    it('answers outside effects too, fresh even inside a batch', () => {
        const selected = signal('x')
        const isSelected = selector(selected)
        expect(isSelected('x')).toBe(true)
        batch(() => {
            selected('y')
            expect(isSelected('y')).toBe(true)
            expect(isSelected('x')).toBe(false)
        })
    })

    it('works in a computed that nothing subscribes to', () => {
        const selected = signal(1)
        const isSelected = selector(selected)
        const label = computed(() => (isSelected(2) ? 'two' : 'other'))
        expect(label()).toBe('other')
        selected(2)
        expect(label()).toBe('two')
        selected(3)
        expect(label()).toBe('other')
    })

    it('keeps working for keys whose readers went away and came back', () => {
        const selected = signal(1)
        const isSelected = selector(selected)
        let value
        const stop = effect(() => { value = isSelected(1) })
        stop()
        selected(2)
        effect(() => { value = isSelected(1) })
        expect(value).toBe(false)
        selected(1)
        expect(value).toBe(true)
    })

    it('stops updating after dispose()', () => {
        const selected = signal(1)
        const isSelected = selector(selected)
        let value
        effect(() => { value = isSelected(2) })
        isSelected.dispose()
        selected(2)
        expect(value).toBe(false)
    })

    it('is a public export, imported explicitly (too common a name to auto-import)', () => {
        expect(publicApi.selector).toBe(selector)
        expect(FuseePreset['fusee-framework']).not.toContain('selector')
    })
})
