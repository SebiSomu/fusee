import { describe, it, expect, afterEach, vi } from 'vitest'
import * as hRuntime from '../core/h.js'
import * as ssrRuntime from '../core/ssr.js'
import { compile } from '../core/compiler/main-compiler.js'
import { mountTemplate as mountStringTemplate } from '../core/compiler.js'
import { signal } from '../core/signal.js'

// Issue 3: loop items are no more reactive than they need to be.
// 1. `key` is never rendered. 2. A binding that reads exactly the key is read once.
// 3. `:key="row"` passes items as plain values, with no item signal.

afterEach(() => vi.restoreAllMocks())

function loadModule(code, runtime, exportName) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, names) => `const {${names}} = __runtime;`)
        .replace(new RegExp(`export\\s+(async\\s+)?function\\s+${exportName}`), (_, isAsync) => `${isAsync ?? ''}function ${exportName}`)
    return new Function('__runtime', `${body}\nreturn ${exportName}`)(runtime)
}

function render(template, ctx, options = {}) {
    const container = document.createElement('div')
    const api = hRuntime.mount(loadModule(compile(template, options).code, hRuntime, 'render'), ctx, {}, container)
    return { container, api }
}

async function renderSSR(template, ctx) {
    return loadModule(compile(template, { target: 'ssr' }).ssrCode, ssrRuntime, 'renderSSR')(ctx, {})
}

const ROWS = '<ul><li f-for="row in rows" :key="row.id" :title="row.label">{{ row.id }}: {{ row.label }}</li></ul>'

describe('1. key is never rendered', () => {
    it('is not an attribute in compiled output, with or without templates', () => {
        for (const templates of [true, false]) {
            const { container } = render(ROWS, { rows: signal([{ id: 1, label: 'a' }, { id: 2, label: 'b' }]) }, { templates })
            expect(container.querySelectorAll('li').length).toBe(2)
            expect(container.querySelector('[key]')).toBe(null)
            expect(container.querySelector('li').title).toBe('a')
        }
    })

    it('is not an attribute in SSR output, and anchor ids are unchanged', async () => {
        const html = await renderSSR(ROWS, { rows: [{ id: 1, label: 'a' }] })
        expect(html).not.toMatch(/\skey=/)
        expect(html).toContain('<!--f-for-item:0:1-->')
        expect(html).toContain('data-f-id="1"')
    })

    it('is not rendered by string templates or h()', () => {
        const container = document.createElement('div')
        mountStringTemplate('<p key="x">a</p><ul><li f-for="n in nums" :key="n">{{ n }}</li></ul>', container, { nums: signal([1, 2]) }, {})
        expect(container.querySelector('[key]')).toBe(null)
        expect(container.querySelectorAll('li').length).toBe(2)

        expect(hRuntime.h('li', { key: () => 1, title: 'x' }).node.outerHTML).toBe('<li title="x"></li>')
        expect(hRuntime.h('li', { key: 'static' }, [], true).node.outerHTML).toBe('<li></li>')
    })

    it('is still a prop on components', () => {
        const { code } = compile('<div><Card f-for="c in cards" :key="c.id" /></div>', { components: ['Card'] })
        expect(code).toContain('"key": () =>')
    })
})

describe('2. a binding that reads exactly the key is read once', () => {
    /** A row whose id getter counts its reads. */
    const counted = (id, label, reads) => ({ get id() { reads.count++; return id }, label })

    it('does not read the key again when a row gets a new item with the same key', () => {
        for (const templates of [true, false]) {
            const reads = { count: 0 }
            const rows = signal([counted(1, 'a', reads), counted(2, 'b', reads)])
            const { container } = render(ROWS, { rows }, { templates })
            expect(container.textContent).toBe('1: a2: b')

            // Same keys, new objects with new labels.
            reads.count = 0
            rows([counted(1, 'A', reads), counted(2, 'B', reads)])
            expect(container.textContent).toBe('1: A2: B')
            // One read per row, by the key function; the {{ row.id }} text is not re-run.
            expect(reads.count, `templates: ${templates}`).toBe(2)
        }
    })

    it('compiles the key read as a plain value and other reads as bindings', () => {
        const { code } = compile(ROWS)
        expect(code).toMatch(/_text\([^,]+, String\(row\(\)\.id\), (?:_\$fx|null)\)/)
        expect(code).toContain('() => String(row().label)')
    })

    it('treats row().id and row.id as the same key', () => {
        const { code } = compile('<ul><li f-for="row in rows" :key="row().id">{{ row.id }}</li></ul>')
        expect(code).toMatch(/_text\([^,]+, String\(row\(\)\.id\), (?:_\$fx|null)\)/)
    })

    it('reads an outer loop key once inside an inner loop, unless an inner variable shadows it', () => {
        const outer = compile('<div><ul f-for="g in groups" :key="g.name"><li f-for="x in g.items" :key="x">{{ g.name }}</li></ul></div>').code
        expect(outer).toMatch(/_text\([^,]+, String\(g\(\)\.name\), (?:_\$fx|null)\)/)
        const shadowed = compile('<div><ul f-for="g in groups" :key="g.name"><li f-for="g in g.items">{{ g.name }}</li></ul></div>').code
        expect(shadowed).toContain('() => String(g().name)')
        expect(shadowed).not.toMatch(/_text\([^,]+, String\(g\(\)\.name\), (?:_\$fx|null)\)/)
    })
})

describe('3. :key="row" passes items as plain values', () => {
    const TAGS = '<ul><li f-for="tag in tags" :key="tag" @click="pick">{{ tag.name }}</li></ul>'

    it('compiles without an item accessor', () => {
        const { code } = compile(TAGS)
        expect(code).toContain('String(tag.name)')
        expect(code).not.toContain('tag()')
        expect(code).toMatch(/\(tag\) => tag,\s*true/)
    })

    it('renders, reorders, adds and removes rows by identity', () => {
        const a = { name: 'a' }, b = { name: 'b' }, c = { name: 'c' }
        const tags = signal([a, b])
        const { container } = render(TAGS, { tags, pick: () => {} })
        const liA = container.querySelector('li')
        expect(container.textContent).toBe('ab')

        tags([b, a, c])
        expect(container.textContent).toBe('bac')
        // Same object, same row: the node is moved, not rebuilt.
        expect(container.querySelectorAll('li')[1]).toBe(liA)

        tags([c])
        expect(container.textContent).toBe('c')
        tags([])
        expect(container.textContent).toBe('')
    })

    it('matches the SSR output', async () => {
        const tags = [{ name: 'x' }, { name: 'y' }]
        const { container } = render(TAGS, { tags: signal(tags), pick: () => {} })
        const div = document.createElement('div')
        div.innerHTML = await renderSSR(TAGS, { tags, pick: () => {} })
        expect(container.textContent).toBe(div.textContent)
    })

    it('works with primitive items', () => {
        const nums = signal([3, 1, 2])
        const { container } = render('<ol><li f-for="n in nums" :key="n">{{ n * 10 }}</li></ol>', { nums })
        expect(container.textContent).toBe('301020')
        nums([1, 2, 3])
        expect(container.textContent).toBe('102030')
    })

    it('keeps the accessor when the body calls row() explicitly, so that code still works', () => {
        const template = '<ul><li f-for="tag in tags" :key="tag">{{ tag().name }}</li></ul>'
        expect(compile(template).code).not.toMatch(/\(tag\) => tag\(?\)?,\s*true/)
        const a = { name: 'a' }
        const tags = signal([a])
        const { container } = render(template, { tags })
        expect(container.textContent).toBe('a')
        tags([a, { name: 'b' }])
        expect(container.textContent).toBe('ab')
    })

    it('hFor(..., plainItems) creates no item signal and hands the item itself to the row', () => {
        const seen = []
        const list = signal([{ id: 1 }, { id: 2 }])
        const fnode = hRuntime.hFor(() => list(), (item) => {
            seen.push(item)
            const el = document.createElement('i')
            el.textContent = String(item.id)
            return { node: el, effects: [] }
        }, (item) => item, true)
        const parent = document.createElement('div')
        hRuntime.insertFNode(parent, fnode)
        expect(seen).toEqual(list())
        expect(typeof seen[0]).toBe('object')
        list([list()[1], list()[0]])
        expect(parent.textContent).toBe('21')
        expect(seen.length).toBe(2)
    })
})
