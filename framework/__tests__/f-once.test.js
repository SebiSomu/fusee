import { describe, it, expect } from 'vitest'
import * as hRuntime from '../core/h.js'
import { compile } from '../core/compiler/main-compiler.js'
import { mountTemplate } from '../core/compiler.js'
import { signal } from '../core/signal.js'

// Correctness issue 1 of PERFORMANCE_PLAN_2: an f-once element with a binding made the
// compiled module throw (it was hoisted to module scope, where `_ctx` does not exist). It now
// renders with the values of its render and never updates, as in string templates.

function loadRender(code) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, n) => `const {${n}} = __runtime;`)
        .replace(/export\s+function\s+render/, 'function render')
    return new Function('__runtime', `${body}\nreturn render`)(hRuntime)
}

const paths = [
    ['compiled, templates', (t, ctx) => mountCompiled(t, ctx, true)],
    ['compiled, h()', (t, ctx) => mountCompiled(t, ctx, false)],
    ['string template', (t, ctx) => {
        const container = document.createElement('div')
        mountTemplate(t, container, ctx, {})
        return container
    }],
]

function mountCompiled(template, ctx, templates) {
    const container = document.createElement('div')
    hRuntime.mount(loadRender(compile(template, { templates }).code), ctx, {}, container)
    return container
}

describe('f-once', () => {
    for (const [name, mount] of paths) {
        describe(name, () => {
            it('renders text and attributes once and does not update them', () => {
                const count = signal(1)
                const title = signal('a')
                const live = signal('x')
                const c = mount('<div><p f-once :title="title()">n={{ count() }}</p><span>{{ live() }}</span></div>', { count, title, live })
                const p = c.querySelector('p')
                expect(p.textContent).toBe('n=1')
                expect(p.title).toBe('a')
                count(2)
                title('b')
                live('y')
                expect(p.textContent).toBe('n=1')
                expect(p.title).toBe('a')
                expect(c.querySelector('span').textContent).toBe('y')
            })

            it('keeps event handlers working', () => {
                let hits = 0
                const c = mount('<div><button f-once @click="hit">go</button></div>', { hit: () => { hits++ } })
                document.body.appendChild(c)
                c.querySelector('button').click()
                expect(hits).toBe(1)
                c.remove()
            })

            it('renders an f-if and an f-for inside it once', () => {
                const show = signal(true)
                const rows = signal([{ id: 1, name: 'a' }])
                const c = mount('<div f-once><b f-if="show()">B</b><ul><li f-for="r in rows" :key="r.id">{{ r.name }}</li></ul></div>', { show, rows })
                expect(c.textContent).toBe('Ba')
                show(false)
                rows([{ id: 1, name: 'a' }, { id: 2, name: 'b' }])
                expect(c.textContent).toBe('Ba')
            })

            it('does not update the rows of a list inside it', () => {
                const label = signal('a')
                const rows = signal([{ id: 1, label }])
                const c = mount('<div><ul f-once><li f-for="r in rows" :key="r.id">{{ r.label() }}</li></ul></div>', { rows })
                expect(c.textContent).toBe('a')
                label('changed')
                expect(c.textContent).toBe('a')
            })

            it('freezes an f-if or f-for written on the f-once element itself', () => {
                const show = signal(true)
                const rows = signal([{ id: 1, name: 'a' }])
                const c = mount('<div><b f-once f-if="show()">B</b><i f-for="r in rows" :key="r.id" f-once>{{ r.name }}</i></div>', { show, rows })
                expect(c.textContent).toBe('Ba')
                show(false)
                rows([{ id: 1, name: 'a' }, { id: 2, name: 'b' }])
                expect(c.textContent).toBe('Ba')
            })
        })
    }

    it('loads the compiled module, and gives each render its own node', () => {
        for (const templates of [true, false]) {
            const { code } = compile('<div><p f-once>{{ n() }}</p></div>', { templates })
            const render = loadRender(code)
            const a = document.createElement('div')
            const b = document.createElement('div')
            hRuntime.mount(render, { n: signal(1) }, {}, a)
            hRuntime.mount(render, { n: signal(2) }, {}, b)
            expect(a.textContent).toBe('1')
            expect(b.textContent).toBe('2')
        }
    })

    it('keeps no binding for what it renders', () => {
        const { code } = compile('<div><p f-once :title="t()">{{ n() }}</p></div>', { templates: false })
        const fnodes = loadRender(code)({ n: signal(1), t: signal('a') }, {})
        expect(fnodes.flatMap(f => f.effects)).toEqual([])
    })
})
