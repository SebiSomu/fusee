import { describe, it, expect, afterEach } from 'vitest'
import * as hRuntime from '../core/h.js'
import * as ssrRuntime from '../core/ssr.js'
import { compile } from '../core/compiler/main-compiler.js'
import { signal, selector } from '../core/signal.js'
import { defineComponent } from '../core/component.js'
import { evaluateExpression } from '../core/evaluator.js'

// Template expressions: free names read from the component, everything the expression binds
// itself (loop variables, arrow parameters, object keys, strings) is left alone. Client and
// SSR output agree.

function loadModule(code, runtime, exportName) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, names) => `const {${names}} = __runtime;`)
        .replace(new RegExp(`export\\s+(async\\s+)?function\\s+${exportName}`), (_, isAsync) => `${isAsync ?? ''}function ${exportName}`)
    return new Function('__runtime', `${body}\nreturn ${exportName}`)(runtime)
}

const mounted = []
afterEach(() => { for (const el of mounted.splice(0)) el.remove() })

function mountTemplate(template, ctx, templates = true) {
    const container = document.createElement('div')
    document.body.appendChild(container)
    mounted.push(container)
    hRuntime.mount(loadModule(compile(template, { templates }).code, hRuntime, 'render'), ctx, {}, container)
    return container
}

async function ssr(template, ctx) {
    const render = loadModule(compile(template, { target: 'ssr' }).ssrCode, ssrRuntime, 'renderSSR')
    const div = document.createElement('div')
    div.innerHTML = await render(ctx, {})
    return div
}

const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }))
const tick = () => Promise.resolve()

describe('template expressions', () => {
    for (const templates of [true, false]) {
        describe(templates ? 'templates' : 'h()', () => {
            it('scopes both branches of a ternary', () => {
                const on = signal(true)
                const el = mountTemplate('<p :class="on() ? yes : no">x</p>', { on, yes: 'is-yes', no: 'is-no' }, templates)
                expect(el.querySelector('p').className).toBe('is-yes')
            })

            it('leaves string and template literals alone', () => {
                const el = mountTemplate('<p :title="\'hello \' + name" :data-x="`n-${name}`">x</p>', { name: 'Ana' }, templates)
                expect(el.querySelector('p').title).toBe('hello Ana')
                expect(el.querySelector('p').dataset.x).toBe('n-Ana')
            })

            it('builds class objects, with shorthand', async () => {
                const flag = signal(true)
                const el = mountTemplate('<p :class="{ on: flag(), off }">x</p>', { flag, off: true }, templates)
                expect(el.querySelector('p').className).toBe('on off')
                flag(false)
                await tick()
                expect(el.querySelector('p').className).toBe('off')
            })

            it('keeps arrow function parameters local', () => {
                const el = mountTemplate('<p>{{ items.filter(x => x.done).map((x, i) => i + x.name).join() }}</p>', {
                    items: [{ name: 'a', done: true }, { name: 'b', done: false }, { name: 'c', done: true }],
                    x: 'not this one',
                }, templates)
                expect(el.textContent).toBe('0a,1c')
            })

            it('selects rows with isSelected(row.id), written as in the README', async () => {
                const rows = signal(Array.from({ length: 5 }, (_, i) => ({ id: i })))
                const selectedId = signal(null)
                const el = mountTemplate(
                    '<ul><li f-for="row in rows" :key="row.id" :class="isSelected(row.id) ? \'active\' : \'\'" @click="selectedId(row.id)">{{ row.id }}</li></ul>',
                    { rows, selectedId, isSelected: selector(selectedId) },
                    templates,
                )
                click(el.querySelectorAll('li')[3])
                await tick()
                expect([...el.querySelectorAll('li.active')].map(li => li.textContent)).toEqual(['3'])
                expect(selectedId()).toBe(3)
            })
        })
    }

    it('runs inline handlers against the component, with $event', () => {
        const count = signal(0)
        const seen = []
        const el = mountTemplate('<button @click="count(count() + 1); log($event.type)">+</button>', { count, log: t => seen.push(t) })
        click(el.querySelector('button'))
        click(el.querySelector('button'))
        expect(count()).toBe(2)
        expect(seen).toEqual(['click', 'click'])
    })

    it('uses an arrow function handler as the handler', () => {
        const picked = []
        const rows = signal([{ id: 'a' }, { id: 'b' }])
        const el = mountTemplate('<ul><li f-for="row in rows" :key="row.id" @click="(e) => pick(row.id, e.type)">x</li></ul>', { rows, pick: (...a) => picked.push(a) })
        click(el.querySelectorAll('li')[1])
        expect(picked).toEqual([['b', 'click']])
    })

    it('calls a method path with the event and keeps its object as this', () => {
        const store = { hits: 0, hit(e) { this.hits++; this.type = e.type } }
        const el = mountTemplate('<button @click="store.hit">x</button>', { store })
        click(el.querySelector('button'))
        expect(store).toMatchObject({ hits: 1, type: 'click' })
    })

    it('reads literal values written as names', () => {
        const el = mountTemplate('<button :disabled="true" :title="Math.max(1, n)">x</button>', { n: 7 })
        expect(el.querySelector('button').disabled).toBe(true)
        expect(el.querySelector('button').title).toBe('7')
    })

    describe('SSR', () => {
        it('renders the same expressions', async () => {
            const html = await ssr(
                '<div><p :class="{ on: flag, off }" :title="`n-${name}`">{{ \'hello \' + name }}</p><span :class="on ? yes : no">{{ items.filter(x => x.done).length }}</span></div>',
                { flag: signal(true), off: false, name: 'Ana', on: true, yes: 'y', no: 'n', items: [{ done: true }, { done: false }] },
            )
            expect(html.querySelector('p').className).toBe('on')
            expect(html.querySelector('p').title).toBe('n-Ana')
            expect(html.querySelector('p').textContent).toBe('hello Ana')
            expect(html.querySelector('span').className).toBe('y')
            expect(html.querySelector('span').textContent).toBe('1')
        })

        it('reads row() and signal calls like the client does', async () => {
            const rows = signal([{ id: 1, label: 'one' }, { id: 2, label: 'two' }])
            const count = signal(5)
            const selectedId = signal(2)
            const template = '<ul><li f-for="row in rows" :key="row().id" :class="isSelected(row.id) ? \'active\' : \'\'">{{ row().label }}-{{ count() }}</li></ul>'
            const ctx = { rows, count, isSelected: selector(selectedId) }
            const html = await ssr(template, ctx)
            expect([...html.querySelectorAll('li')].map(li => li.textContent)).toEqual(['one-5', 'two-5'])
            expect([...html.querySelectorAll('li.active')].map(li => li.textContent)).toEqual(['two-5'])
            const client = mountTemplate(template, ctx)
            expect([...client.querySelectorAll('li')].map(li => li.textContent)).toEqual(['one-5', 'two-5'])
        })
    })
})

describe('string templates (runtime evaluator)', () => {
    const ctx = { on: signal(true), yes: 'y', no: 'n', name: 'Ana', id: 7, row: { id: 3 }, flag: signal(false), count: signal(4) }

    it('reads the same expressions', () => {
        expect(evaluateExpression('on ? yes : no', ctx)).toBe('y')
        expect(evaluateExpression('`n-${name}`', ctx)).toBe('n-Ana')
        expect(evaluateExpression('count() + count', ctx)).toBe(8)
    })

    it('keeps object keys, property names and strings as written', () => {
        expect(evaluateExpression('{ on: on, flag }', ctx)).toEqual({ on: true, flag: false })
        expect(evaluateExpression('row.id', ctx)).toBe(3)
        expect(evaluateExpression("'id: ' + id", ctx)).toBe('id: 7')
        expect(evaluateExpression('`${ { a: flag }.a }`', ctx)).toBe('false')
    })

    it('renders and handles events like compiled templates', async () => {
        const rows = signal([{ id: 1 }, { id: 2 }, { id: 3 }])
        const sel = signal(null)
        const count = signal(0)
        const picked = []
        const Comp = defineComponent({
            setup() {
                return {
                    rows, sel, count, id: 99, name: 'Ana', flag: signal(true), off: true,
                    pick: (v, type) => { picked.push([v, type]); sel(v) },
                    template: '<div><p :class="{ on: flag, off }" :title="\'id: \' + id">{{ `n-${name}` }}</p>'
                        + '<ul><li f-for="row in rows" :key="row.id" :class="sel() === row.id ? \'active\' : \'\'" @click="pick(row.id, $event.type)">{{ row.id }}</li></ul>'
                        + '<button @click="count(count() + 1); count(count() + 1)">+</button></div>',
                }
            },
        })
        const container = document.createElement('div')
        document.body.appendChild(container)
        mounted.push(container)
        Comp().render(container)
        const p = container.querySelector('p')
        expect([p.className, p.title, p.textContent]).toEqual(['on off', 'id: 99', 'n-Ana'])
        click(container.querySelectorAll('li')[1])
        click(container.querySelector('button'))
        await tick()
        expect(picked).toEqual([[2, 'click']])
        expect(count()).toBe(2)
        expect([...container.querySelectorAll('li.active')].map(li => li.textContent)).toEqual(['2'])
    })
})
