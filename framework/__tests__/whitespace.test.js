import { describe, it, expect, vi, afterEach } from 'vitest'
import * as hRuntime from '../core/h.js'
import * as ssrRuntime from '../core/ssr.js'
import { compile } from '../core/compiler/main-compiler.js'
import { mountTemplate as mountRuntimeTemplate, condenseWhitespace } from '../core/compiler.js'
import { signal, disposeEffect } from '../core/signal.js'

// Issue 2, fixes 1 and 2: whitespace condensing in every render path, and hText creating its
// node with the first value. The rule itself is unit-tested in Rust (transformer.rs).

afterEach(() => vi.restoreAllMocks())

/** Evaluates compiled module code with its runtime import bound to the given module. */
function loadModule(code, runtime, exportName) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, names) => `const {${names}} = __runtime;`)
        .replace(new RegExp(`export\\s+(async\\s+)?function\\s+${exportName}`), (_, isAsync) => `${isAsync ?? ''}function ${exportName}`)
    return new Function('__runtime', `${body}\nreturn ${exportName}`)(runtime)
}

function renderCompiled(template, ctx) {
    const container = document.createElement('div')
    hRuntime.mount(loadModule(compile(template).code, hRuntime, 'render'), ctx, {}, container)
    return container
}

async function renderSSR(template, ctx) {
    const html = await loadModule(compile(template, { target: 'ssr' }).ssrCode, ssrRuntime, 'renderSSR')(ctx, {})
    const container = document.createElement('div')
    container.innerHTML = html
    return container
}

function renderRuntime(template, ctx) {
    const container = document.createElement('div')
    mountRuntimeTemplate(template, container, ctx, {})
    return container
}

/** Tags and text only: comments (hydration anchors) and attributes ignored, adjacent text merged. */
function shape(node) {
    let out = ''
    let text = null
    const flush = () => { if (text !== null) out += JSON.stringify(text); text = null }
    for (let n = node.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) text = (text ?? '') + n.data
        else if (n.nodeType === 1) {
            flush()
            out += `<${n.localName}>[${shape(n)}]`
        }
    }
    flush()
    return out
}

const ctx = () => ({ name: 'Ada', other: 'Bob', rows: [{ id: 1, label: 'one' }, { id: 2, label: 'two' }] })

const cases = [
    ['indented table row', '<table>\n  <tbody>\n    <tr>\n      <td>{{ name }}</td>\n      <td>{{ other }}</td>\n    </tr>\n  </tbody>\n</table>\n',
        '<table>[<tbody>[<tr>[<td>["Ada"]<td>["Bob"]]]]'],
    ['text and mustaches across lines', '<p>Hello\n    {{ name }}  and\n   {{ other }}!</p>',
        '<p>["Hello Ada and Bob!"]'],
    ['inline elements keep one space', '<div>\n  <b>x</b> <i>y</i>\n  <span>{{ name }}</span>\n</div>',
        '<div>[<b>["x"]" "<i>["y"]<span>["Ada"]]'],
    ['element then mustache on the next line', '<p><b>x</b>\n    {{ name }}</p>',
        '<p>[<b>["x"]" Ada"]'],
    ['blank lines between list items', '<ul>\n  <li>a</li>\n\n  <li>b</li>\n</ul>',
        '<ul>[<li>["a"]<li>["b"]]'],
    ['non-breaking spaces kept', '<p>a   b</p>',
        '<p>["a   b"]'],
]

describe('whitespace condensing: same nodes on every render path', () => {
    it.each(cases)('%s', async (_, template, expected) => {
        const compiled = shape(renderCompiled(template, ctx()))
        const server = shape(await renderSSR(template, ctx()))
        const runtime = shape(renderRuntime(template, ctx()))
        expect(compiled).toBe(expected)
        expect(server).toBe(expected)
        expect(runtime).toBe(expected)
    })

    it('renders the benchmark row with 2 child nodes per <tr> instead of 5', () => {
        const template = '<table>\n  <tbody>\n    <tr f-for="row in rows" :key="row.id">\n      <td>{{ row.id }}</td>\n      <td>{{ row.label }}</td>\n    </tr>\n  </tbody>\n</table>'
        const tr = renderCompiled(template, ctx()).querySelector('tr')
        expect(tr.childNodes.length).toBe(2)
        expect([...tr.children].map(td => td.childNodes.length)).toEqual([1, 1])
    })

    it('leaves <pre> content as written on every path', async () => {
        const template = '<div>\n  <pre>  keep    this\n  too</pre>\n</div>'
        const expected = '<div>[<pre>["  keep    this\\n  too"]]'
        expect(shape(renderCompiled(template, ctx()))).toBe(expected)
        expect(shape(await renderSSR(template, ctx()))).toBe(expected)
        expect(shape(renderRuntime(template, ctx()))).toBe(expected)
    })

    it('drops one newline right after <pre>, <listing> and <textarea> on every path, as HTML parsing does', async () => {
        // SSR output and string templates are parsed as HTML, which drops it; the compiled
        // client builds text nodes directly, so the compiler drops it from the source.
        // Correctness issue 2 of PERFORMANCE_PLAN_2.
        const cases = [
            ['<pre>\nx</pre>', '<pre>["x"]'],
            ['<pre>\n\nx</pre>', '<pre>["\\nx"]'],
            ['<pre>x\n</pre>', '<pre>["x\\n"]'],
            ['<listing>\nx</listing>', '<listing>["x"]'],
            ['<div><textarea>\nx</textarea></div>', '<div>[<textarea>["x"]]'],
        ]
        for (const [template, expected] of cases) {
            for (const templates of [true, false]) {
                const container = document.createElement('div')
                hRuntime.mount(loadModule(compile(template, { templates }).code, hRuntime, 'render'), ctx(), {}, container)
                expect(shape(container), `${template}, templates: ${templates}`).toBe(expected)
            }
            expect(shape(await renderSSR(template, ctx())), `${template}, SSR`).toBe(expected)
            expect(shape(renderRuntime(template, ctx())), `${template}, string template`).toBe(expected)
        }
    })

    it('keeps a newline that comes from a value after <pre> on every path', async () => {
        const template = '<pre>{{ text }}</pre>'
        const c = () => ({ text: '\nx' })
        expect(shape(renderCompiled(template, c()))).toBe('<pre>["\\nx"]')
        expect(shape(await renderSSR(template, c()))).toBe('<pre>["\\nx"]')
        expect(shape(renderRuntime(template, c()))).toBe('<pre>["\\nx"]')
    })

    it('emits no whitespace-only text in compiled client or SSR code', () => {
        const { code, ssrCode } = compile('<div>\n  <p>{{ a }}</p>\n  <p>b</p>\n</div>\n', { target: 'both' })
        expect(code).not.toMatch(/hText\("\s+"\)/)
        expect(ssrCode).not.toMatch(/\+= "\s+"/)
    })
})

describe('condenseWhitespace() on a parsed template', () => {
    it('applies the rule in place and leaves comments alone', () => {
        const root = document.createElement('div')
        root.innerHTML = '\n  <p>a</p>\n  <!-- note -->\n  <p>b   c</p>\n'
        condenseWhitespace(root)
        expect(root.innerHTML).toBe('<p>a</p><!-- note --><p>b c</p>')
    })

    it('treats text split by a comment as one piece of text, as the compiler does', () => {
        const root = document.createElement('div')
        root.innerHTML = '<p>a <!-- c --> b</p>'
        condenseWhitespace(root)
        expect(root.querySelector('p').textContent).toBe('a b')
        expect(shape(renderCompiled('<p>a <!-- c --> b</p>', {}))).toBe('<p>["a b"]')
    })

    it('does not touch textarea, script, style or template content', () => {
        const root = document.createElement('div')
        root.innerHTML = '<textarea>  a\n  b  </textarea><style> a  { } </style>'
        condenseWhitespace(root)
        expect(root.querySelector('textarea').value).toBe('  a\n  b  ')
        expect(root.querySelector('style').textContent).toBe(' a  { } ')
    })
})

describe('hText()', () => {
    it('creates a static text node with its value', () => {
        const { node, effects } = hRuntime.hText('hi')
        expect(node.data).toBe('hi')
        expect(effects).toEqual([])
    })

    it('creates a reactive text node already holding its first value', () => {
        const s = signal('first')
        const { node } = hRuntime.hText(() => s())
        expect(node.nodeType).toBe(3)
        expect(node.data).toBe('first')
        s('second')
        expect(node.data).toBe('second')
    })

    it('writes the node only when the string changed', () => {
        const s = signal(1)
        const { node } = hRuntime.hText(() => (s() > 0 ? 'positive' : 'other'))
        let writes = 0
        const proto = Object.getPrototypeOf(node)
        const desc = Object.getOwnPropertyDescriptor(CharacterData.prototype, 'data')
        Object.defineProperty(node, 'data', {
            get() { return desc.get.call(this) },
            set(v) { writes++; desc.set.call(this, v) },
            configurable: true,
        })
        expect(proto).toBeTruthy()
        s(2)
        s(3)
        expect(writes).toBe(0)
        expect(node.data).toBe('positive')
        s(-1)
        expect(writes).toBe(1)
        expect(node.data).toBe('other')
    })

    it('renders null and undefined as empty text', () => {
        const s = signal(null)
        const { node } = hRuntime.hText(() => s())
        expect(node.data).toBe('')
        s(undefined)
        expect(node.data).toBe('')
        s(0)
        expect(node.data).toBe('0')
    })

    it('stops updating after its effect is disposed', () => {
        const s = signal('a')
        const { node, effects } = hRuntime.hText(() => s())
        // An fnode's effects hold cleanup functions and leaf bindings alike.
        effects.forEach(disposeEffect)
        s('b')
        expect(node.data).toBe('a')
    })
})
