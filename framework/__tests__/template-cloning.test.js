import { describe, it, expect, vi, afterEach } from 'vitest'
import * as hRuntime from '../core/h.js'
import { compile } from '../core/compiler/main-compiler.js'
import { signal } from '../core/signal.js'

// Issue 2, fix 3: template cloning. Every template here is rendered twice, with templates
// (the default) and with `templates: false` (one h() call per element, the old output), and
// the two DOMs must stay identical through the initial render, updates, events and unmount.
// The corpus includes the cases the HTML parser would otherwise rearrange.

afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
})

function loadRender(code) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, names) => `const {${names}} = __runtime;`)
        .replace(/export\s+function\s+render/, 'function render')
    return new Function('__runtime', `${body}\nreturn render`)(hRuntime)
}

/** A stand-in component: renders its label prop and default slot. */
function Badge(props, { slots }) {
    let el
    return {
        render(container) {
            el = document.createElement('em')
            el.textContent = String(props.label ?? '')
            for (const fnode of slots.default?.() ?? []) if (fnode?.node) hRuntime.insertFNode(el, fnode)
            container.appendChild(el)
        },
        unmount() { el?.remove() },
    }
}

function renderBoth(template, makeCtx) {
    const out = {}
    for (const templates of [true, false]) {
        const ctx = makeCtx()
        const container = document.createElement('div')
        document.body.appendChild(container)
        const render = loadRender(compile(template, { templates, components: ['Badge'] }).code)
        const api = hRuntime.mount(render, ctx, { Badge }, container)
        out[templates ? 'cloned' : 'built'] = { ctx, container, api }
    }
    return out
}

/** Markup plus live form values (properties are not in the markup). */
function snapshot(container) {
    const values = [...container.querySelectorAll('input, textarea, select')].map(el =>
        el.type === 'checkbox' ? `${el.checked}` : el.value)
    return container.innerHTML + ' | ' + JSON.stringify(values)
}

const sig = (v) => signal(v)

const cases = [
    {
        name: 'benchmark table rows',
        template: '<table class="table">\n  <tbody>\n    <tr f-for="row in rows" :key="row.id" :class="row.id === selected ? \'danger\' : \'\'">\n      <td class="col-id">{{ row.id }}</td>\n      <td class="col-label"><a>{{ row.label }}</a></td>\n    </tr>\n  </tbody>\n</table>',
        ctx: () => ({ rows: sig([{ id: 1, label: 'one' }, { id: 2, label: 'two' }, { id: 3, label: 'three' }]), selected: sig(0) }),
        steps: [
            c => c.selected(2),
            c => c.rows([...c.rows()].reverse()),
            c => c.rows([...c.rows(), { id: 4, label: 'four' }]),
            c => c.rows(c.rows().filter(r => r.id !== 3)),
            c => c.rows([]),
        ],
    },
    {
        name: 'text and interpolations mixed',
        template: '<p>Hello, {{ name }}! You have {{ count }} items &amp; {{ count * 2 }} points.</p>',
        ctx: () => ({ name: sig('Ada'), count: sig(1) }),
        steps: [c => c.name('Bob'), c => c.count(5), c => c.name('')],
    },
    {
        name: 'static and dynamic attributes',
        template: '<div class="a" id="x" data-k="1" :title="name" :hidden="flag"><input type="checkbox" disabled><a href="/x?a=1&b=2" :class="flag ? \'on\' : \'\'">link</a></div>',
        ctx: () => ({ name: sig('t'), flag: sig(false) }),
        steps: [c => c.flag(true), c => c.name('u'), c => c.flag(false)],
    },
    {
        name: 'static class plus :class on one element, in either order',
        template: '<div><span class="static" :class="flag ? \'on\' : \'\'">x</span><b :class="flag ? \'on\' : \'\'" class="static">z</b></div>',
        ctx: () => ({ flag: sig(true) }),
        steps: [c => c.flag(false), c => c.flag(true)],
    },
    {
        name: 'events',
        template: '<div><button class="inc" @click="inc">{{ count }}</button><button class="add" @click="addTen">add</button></div>',
        ctx: () => { const count = sig(0); return { count, inc: () => count(count() + 1), addTen: () => count(count() + 10) } },
        steps: [
            (c, el) => el.querySelector('.inc').click(),
            (c, el) => el.querySelector('.add').click(),
            (c, el) => el.querySelector('.inc').click(),
        ],
    },
    {
        name: 'f-show, f-html and f-model',
        template: '<form><p f-show="flag">shown</p><div f-html="html"></div><input f-model="name"><textarea>{{ name }}</textarea></form>',
        ctx: () => ({ flag: sig(true), html: sig('<b>bold</b>'), name: sig('a') }),
        steps: [
            c => c.flag(false),
            c => c.html('<i>it</i>'),
            (c, el) => { const i = el.querySelector('input'); i.value = 'typed'; i.dispatchEvent(new Event('input')) },
            c => c.name('set'),
        ],
    },
    {
        name: 'f-if / f-else between static siblings',
        template: '<div><span>a</span><b f-if="flag">yes {{ name }}</b><i f-else>no</i><span>z</span></div>',
        ctx: () => ({ flag: sig(true), name: sig('x') }),
        steps: [c => c.flag(false), c => c.name('y'), c => c.flag(true)],
    },
    {
        name: 'nested loops',
        template: '<div><ul f-for="g in groups" :key="g.name"><li f-for="item in g.items" :key="item.id"><b>{{ g.name }}</b> <i>{{ item.id }}</i></li></ul></div>',
        ctx: () => ({ groups: sig([{ name: 'a', items: [{ id: 1 }, { id: 2 }] }, { name: 'b', items: [{ id: 3 }] }]) }),
        steps: [c => c.groups([{ name: 'b', items: [{ id: 3 }, { id: 4 }] }])],
    },
    {
        name: '<tr> directly in <table> (the parser would add <tbody>)',
        template: '<table><tr><td>{{ a }}</td></tr><tr f-for="r in rows" :key="r"><td>{{ r }}</td></tr></table>',
        ctx: () => ({ a: sig('x'), rows: sig([1, 2]) }),
        steps: [c => c.a('y'), c => c.rows([2, 3])],
    },
    {
        name: 'text directly in table parts (the parser would move it out)',
        template: '<table><tbody><tr>{{ a }}<td>x</td> tail</tr></tbody></table>',
        ctx: () => ({ a: sig('lead') }),
        steps: [c => c.a('changed')],
    },
    {
        name: 'blocks inside <p> (the parser would close the <p>)',
        template: '<p>text<span><div>block {{ a }}</div></span>after<ul><li>x</li></ul></p>',
        ctx: () => ({ a: sig(1) }),
        steps: [c => c.a(2)],
    },
    {
        name: 'nested <a>, <button>, <form>, <li>, headings',
        template: '<div><a href="#1"><span><a href="#2">inner {{ a }}</a></span></a><button>b<span><button>c</button></span></button><form><div><form>f</form></div></form><ul><li>a<li>b</li></li></ul><h1>a<h2>b</h2></h1><dl><dt>t<dd>d</dd></dt></dl></div>',
        ctx: () => ({ a: sig(1) }),
        steps: [c => c.a(2)],
    },
    {
        name: 'caption, colgroup and select',
        template: '<div><table><caption>{{ name }}</caption><colgroup><col span="2"></colgroup><tbody><tr><td>1</td></tr></tbody></table><select><option value="a">A</option><option value="b">{{ name }}</option><span>no</span></select></div>',
        ctx: () => ({ name: sig('cap') }),
        steps: [c => c.name('new')],
    },
    {
        name: 'pre with a leading newline, CR characters and entities',
        template: '<div><pre>\n  line1\r\n  {{ name }}</pre><p title="a &amp; b &quot;q&quot; <x>">5 &lt; 6 &amp; "x" > 2 <b> </b></p></div>',
        ctx: () => ({ name: sig('n') }),
        steps: [c => c.name('m')],
    },
    {
        name: 'SVG keeps h() (namespace)',
        template: '<div><svg viewBox="0 0 10 10"><circle :r="count" cx="5" cy="5"></circle><text>{{ count }}</text></svg><p>{{ count }}</p></div>',
        ctx: () => ({ count: sig(1) }),
        steps: [c => c.count(3)],
    },
    {
        name: 'custom element with static and dynamic props',
        template: '<div><my-el bar="x" :foo="name"><span>{{ name }}</span></my-el></div>',
        ctx: () => ({ name: sig('a') }),
        steps: [c => c.name('b')],
    },
    {
        name: 'components and slots',
        template: '<section><h3>{{ title }}</h3><Badge :label="title"><b>{{ title }}</b></Badge><p>after</p></section>',
        ctx: () => ({ title: sig('t1') }),
        steps: [c => c.title('t2')],
    },
    {
        name: 'several root nodes with text',
        template: '{{ name }} <b>x</b> tail <i>{{ name }}</i>',
        ctx: () => ({ name: sig('a') }),
        steps: [c => c.name('b')],
    },
    {
        name: 'deep static tree with dynamic leaves',
        template: '<section><header><h1>{{ title }}</h1><nav><a href="/">Home</a> <a href="/x">X</a></nav></header><ul><li>one</li><li>{{ name }}</li><li>three</li></ul><footer><small>end</small></footer></section>',
        ctx: () => ({ title: sig('T'), name: sig('N') }),
        steps: [c => c.title('T2'), c => c.name('N2')],
    },
]

describe('template cloning renders exactly what h() renders', () => {
    it.each(cases.map(c => [c.name, c]))('%s', (_, testCase) => {
        const { cloned, built } = renderBoth(testCase.template, testCase.ctx)
        expect(snapshot(cloned.container)).toBe(snapshot(built.container))
        testCase.steps.forEach((step, i) => {
            step(cloned.ctx, cloned.container)
            step(built.ctx, built.container)
            expect(snapshot(cloned.container), `after step ${i + 1}`).toBe(snapshot(built.container))
        })
        cloned.api.unmount()
        built.api.unmount()
        expect(cloned.container.innerHTML).toBe('')
        // Bindings are disposed: further signal updates must not throw or write anywhere.
        for (const step of testCase.steps.filter(s => s.length < 2)) expect(() => step(cloned.ctx, cloned.container)).not.toThrow()
        expect(cloned.container.innerHTML).toBe('')
    })
})

describe('template cloning: intended difference from h()', () => {
    it('applies an initial :value on <select>, which h() lost (it set it before the options existed)', () => {
        const template = '<select :value="sel"><option value="a">A</option><option value="b">B</option></select>'
        const { cloned, built } = renderBoth(template, () => ({ sel: sig('b') }))
        expect(cloned.container.querySelector('select').value).toBe('b')
        expect(built.container.querySelector('select').value).toBe('a')
        // Updates behave the same on both.
        cloned.ctx.sel('a'); built.ctx.sel('a')
        expect(snapshot(cloned.container)).toBe(snapshot(built.container))
    })

    it('keeps static checked/value as real attributes, as SSR outputs them (h() set only the property)', () => {
        const template = '<form><input type="checkbox" checked><input value="x"></form>'
        const { cloned, built } = renderBoth(template, () => ({}))
        const [box, text] = cloned.container.querySelectorAll('input')
        const [box0, text0] = built.container.querySelectorAll('input')
        // Same live state...
        expect([box.checked, text.value]).toEqual([box0.checked, text0.value])
        // ...and the markup matches the server's, so a form reset restores it.
        expect(box.hasAttribute('checked')).toBe(true)
        expect(text.getAttribute('value')).toBe('x')
        cloned.container.querySelector('form').reset()
        expect([box.checked, text.value]).toEqual([true, 'x'])
    })
})

describe('template cloning fixes hoisted static subtrees', () => {
    // A static element with 2+ children used to be hoisted as one module-level DOM node,
    // shared by every render: it could only be in one place, so it showed up once.
    it('renders a static subtree in every row of a loop', () => {
        const template = '<ul><li f-for="x in xs" :key="x"><span><b>a</b><i>b</i></span>{{ x }}</li></ul>'
        const { cloned, built } = renderBoth(template, () => ({ xs: sig([1, 2, 3]) }))
        expect(cloned.container.querySelectorAll('li > span').length).toBe(3)
        // The old output (templates: false) still shows the bug.
        expect(built.container.querySelectorAll('li > span').length).toBe(1)
    })

    it('renders a static template in every mount', () => {
        const render = loadRender(compile('<nav><a href="/">Home</a><a href="/x">X</a></nav>').code)
        const a = document.createElement('div')
        const b = document.createElement('div')
        hRuntime.mount(render, {}, {}, a)
        hRuntime.mount(render, {}, {}, b)
        expect(a.innerHTML).toBe('<nav><a href="/">Home</a><a href="/x">X</a></nav>')
        expect(b.innerHTML).toBe(a.innerHTML)
    })
})

describe('template cloning output', () => {
    const rowTemplate = '<table><tbody><tr f-for="row in rows" :key="row.id"><td>{{ row.id }}</td><td>{{ row.label }}</td></tr></tbody></table>'

    it('clones one template per row instead of creating each element', () => {
        const { code } = compile(rowTemplate)
        expect(code).toContain('_template("<tr><td> </td><td> </td></tr>")')
        expect(code).not.toMatch(/\bh\("t[rd]"/)
    })

    it('creates the template once and clones it per row', () => {
        const create = vi.spyOn(document, 'createElement')
        const rows = sig(Array.from({ length: 50 }, (_, i) => ({ id: i, label: `r${i}` })))
        const container = document.createElement('div')
        hRuntime.mount(loadRender(compile(rowTemplate).code), { rows }, {}, container)
        expect(container.querySelectorAll('tr').length).toBe(50)
        // One <template> per distinct template (table + row), not one element per node.
        expect(create.mock.calls.filter(([tag]) => tag === 'template').length).toBeLessThanOrEqual(2)
        expect(create.mock.calls.filter(([tag]) => tag === 'td' || tag === 'tr').length).toBe(0)
    })

    it('can be turned off with templates: false', () => {
        const { code } = compile(rowTemplate, { templates: false })
        expect(code).not.toContain('_template(')
        expect(code).toContain('h("tr"')
    })

    it('keeps the client module free of DOM work until first render', () => {
        const create = vi.spyOn(document, 'createElement')
        loadRender(compile(rowTemplate).code)
        expect(create).not.toHaveBeenCalled()
    })
})
