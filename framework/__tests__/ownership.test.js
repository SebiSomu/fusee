import { describe, it, expect, afterEach, vi } from 'vitest'
import * as hRuntime from '../core/h.js'
import { compile } from '../core/compiler/main-compiler.js'
import { defineCompiledComponent } from '../core/component.js'
import { signal, onCleanup, watch, renderInRoot, disposeRoot, effect } from '../core/signal.js'

// Issue 5: every f-for row and f-if branch has its own owner. Its effects and onCleanup
// callbacks belong to it and go with it; components no longer collect them, which kept
// removed rows alive until the component unmounted.

afterEach(() => vi.restoreAllMocks())

function loadRender(code) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, n) => `const {${n}} = __runtime;`)
        .replace(/export\s+function\s+render/, 'function render')
    return new Function('__runtime', `${body}\nreturn render`)(hRuntime)
}

const component = (template, setup, components = {}, templates = true) => defineCompiledComponent({
    setup,
    components,
    render: loadRender(compile(template, { templates, components: Object.keys(components) }).code),
})

describe('rows and branches do not stay in the component', () => {
    for (const templates of [true, false]) {
        it(`a component with 1,000 rows keeps no row effects (templates: ${templates})`, () => {
            const rows = signal(Array.from({ length: 1000 }, (_, i) => ({ id: i, label: signal(`r${i}`) })))
            const flag = signal(true)
            const Comp = component(
                '<div><ul><li f-for="r in rows" :key="r.id" :title="r.id">{{ r.label() }}</li></ul><p f-if="flag">{{ flag }}</p></div>',
                () => ({ rows, flag }), {}, templates)
            const api = Comp({})
            const container = document.createElement('div')
            api.render(container)
            expect(container.querySelectorAll('li').length).toBe(1000)
            // Only the component's own bindings and blocks, not 2 per row (it was 2,005).
            expect(api.instance._effects.length).toBeLessThan(20)

            const removed = rows()[0]
            const removedLi = container.querySelector('li')
            rows([])
            for (let i = 0; i < 20; i++) flag(i % 2 === 0)
            expect(api.instance._effects.length).toBeLessThan(20)
            // The removed row's bindings are disposed.
            removed.label('changed')
            expect(removedLi.textContent).toBe('r0')

            api.unmount()
            expect(api.instance._effects.length).toBe(0)
        }, 30000)
    }
})

describe('onCleanup and effects inside rows and branches', () => {
    it('runs onCleanup of a component in a row when the row is removed', () => {
        const cleaned = []
        const Item = component('<span>{{ id }}</span>', (props) => {
            const id = props.id
            onCleanup(() => cleaned.push(id))
            return { id }
        })
        const rows = signal([1, 2, 3])
        const List = component('<ul><li f-for="n in rows" :key="n"><Item :id="n" /></li></ul>', () => ({ rows }), { Item })
        const api = List({})
        const container = document.createElement('div')
        api.render(container)
        expect(container.textContent).toBe('123')
        rows([1, 3])
        expect(cleaned).toEqual([2])
        rows([])
        expect(cleaned.sort()).toEqual([1, 2, 3])
    })

    it('stops a watch inside a row component when the row is removed', () => {
        const source = signal(0)
        const calls = []
        const Item = component('<b>{{ id }}</b>', (props) => {
            const id = props.id
            watch(source, (v) => calls.push(`${id}:${v}`))
            return { id }
        })
        const rows = signal([1, 2])
        const List = component('<div><p f-for="n in rows" :key="n"><Item :id="n" /></p></div>', () => ({ rows }), { Item })
        List({}).render(document.createElement('div'))
        source(1)
        expect(calls.sort()).toEqual(['1:1', '2:1'])
        rows([2])
        calls.length = 0
        source(2)
        expect(calls).toEqual(['2:2'])
    })

    it('runs onCleanup of a component in an f-if branch when the branch switches', () => {
        const cleaned = []
        const Panel = component('<i>{{ name }}</i>', (props) => {
            const name = props.name
            onCleanup(() => cleaned.push(name))
            return { name }
        })
        const show = signal(true)
        const Page = component('<div><Panel f-if="show" name="a" /><p f-else>off</p></div>', () => ({ show }), { Panel })
        const container = document.createElement('div')
        Page({}).render(container)
        expect(container.textContent).toBe('a')
        show(false)
        expect(cleaned).toEqual(['a'])
        expect(container.textContent).toBe('off')
        show(true)
        show(false)
        expect(cleaned).toEqual(['a', 'a'])
    })

    it('still disposes everything when the component unmounts', () => {
        const label = signal('x')
        const rows = signal([1, 2])
        const Comp = component('<ul><li f-for="n in rows" :key="n">{{ label }}</li></ul>', () => ({ rows, label }))
        const api = Comp({})
        const container = document.createElement('div')
        api.render(container)
        const li = container.querySelector('li')
        api.unmount()
        label('y')
        expect(li.textContent).toBe('x')
    })
})

describe('row owners', () => {
    it('keeps no owner for a row that registered nothing', () => {
        const holder = {}
        const value = renderInRoot(() => 42, holder)
        expect(value).toBe(42)
        expect(holder.root).toBe(null)
    })

    it('keeps the owner of a row with effects or cleanups, and disposes them together', () => {
        const holder = {}
        const s = signal(0)
        let runs = 0
        let cleaned = 0
        renderInRoot(() => {
            effect(() => { s(); runs++ })
            onCleanup(() => cleaned++)
        }, holder)
        expect(holder.root).not.toBe(null)
        s(1)
        expect(runs).toBe(2)
        disposeRoot(holder.root)
        s(2)
        expect(runs).toBe(2)
        expect(cleaned).toBe(1)
        disposeRoot(holder.root)
        expect(cleaned).toBe(1)
    })
})

describe('h() records', () => {
    it('keep only the node and its effects', () => {
        expect(Object.keys(hRuntime.h('div', { title: 'x' }, [hRuntime.hText('a')]))).toEqual(['node', 'effects'])
    })
})
