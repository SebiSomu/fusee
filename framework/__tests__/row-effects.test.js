import { describe, it, expect, vi } from 'vitest'
import * as hRuntime from '../core/h.js'
import { signal, selector, batch, bindingEffect, disposeEffect } from '../core/signal.js'
import { defineCompiledComponent } from '../core/component-core.js'

// Weak area 2 of PERFORMANCE_PLAN_2: a row keeps less per binding.
// - Leaf bindings (text, attribute, f-show, f-html) are binding nodes: their state is on the
//   node, not in closures, and an effects list holds the node itself (disposeEffect()), with
//   no `() => node._dispose()` closure per binding.
// - A binding whose first run read no signal is not kept.
// - The compiler collects a row's effects in one array literal of the exact size.

function loadModule(code, runtime, exportName) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, names) => `const {${names}} = __runtime;`)
        .replace(new RegExp(`export\\s+(async\\s+)?function\\s+${exportName}`), (_, isAsync) => `${isAsync ?? ''}function ${exportName}`)
    return new Function('__runtime', `${body}\nreturn ${exportName}`)(runtime)
}

const runText = function () { this._dom.data = String(this._get()) }

describe('bindingEffect()', () => {
    it('runs at once, updates, and is disposed through disposeEffect()', () => {
        const s = signal('a')
        const node = document.createTextNode('')
        const binding = bindingEffect(runText, node, () => s(), null)
        expect(node.data).toBe('a')
        s('b')
        expect(node.data).toBe('b')
        disposeEffect(binding)
        s('c')
        expect(node.data).toBe('b')
    })

    it('is not kept when its first run read no signal', () => {
        const node = document.createTextNode('')
        const plain = { label: 'x' }
        expect(bindingEffect(runText, node, () => plain.label, null)).toBe(null)
        expect(node.data).toBe('x')
    })

    it('is collected by the component rendering it only when kept', () => {
        const s = signal(1)
        let kept = null
        const Comp = defineCompiledComponent({
            setup: () => ({}),
            render: () => {
                const live = hRuntime.hText(() => s())
                kept = live.effects[0]
                return [live, hRuntime.hText(() => 'fixed')]
            },
        })
        const { render, instance } = Comp({}, {})
        render(document.createElement('div'))
        // Once through the effect hook and once from the rendered node's effects.
        expect(new Set(instance._effects)).toEqual(new Set([kept]))
    })
})

describe('disposeEffect()', () => {
    it('runs cleanup functions and ignores empty slots', () => {
        const fn = vi.fn()
        disposeEffect(fn)
        disposeEffect(null)
        disposeEffect(undefined)
        expect(fn).toHaveBeenCalledTimes(1)
    })
})

describe('leaf binding helpers', () => {
    it('_text and _attr return their binding and push it only when given a list', () => {
        const s = signal('a')
        const el = document.createElement('p')
        el.appendChild(document.createTextNode(' '))
        const list = []
        const t = hRuntime._text(el.firstChild, () => s(), null)
        const a = hRuntime._attr(el, 'title', () => s(), list)
        expect(t).not.toBe(null)
        expect(list).toEqual([a])
        s('b')
        expect(el.textContent).toBe('b')
        expect(el.title).toBe('b')
        disposeEffect(t)
        disposeEffect(a)
        s('c')
        expect(el.textContent).toBe('b')
        expect(el.title).toBe('b')
    })

    it('_text with a plain value makes no binding', () => {
        const el = document.createElement('p')
        el.appendChild(document.createTextNode(' '))
        const list = []
        expect(hRuntime._text(el.firstChild, 'x', list)).toBe(null)
        expect(list).toEqual([])
        expect(el.textContent).toBe('x')
    })

    it('hText keeps no binding for a getter that reads no signal, and still makes its node', () => {
        const { node, effects } = hRuntime.hText(() => 'fixed')
        expect(node.data).toBe('fixed')
        expect(effects).toEqual([])

        const s = signal('a')
        const live = hRuntime.hText(() => s())
        expect(live.effects).toHaveLength(1)
        s('b')
        expect(live.node.data).toBe('b')
        live.effects.forEach(disposeEffect)
        s('c')
        expect(live.node.data).toBe('b')
    })

    it('h() props: bindings, f-show and f-html update and dispose; constant ones are dropped', () => {
        const s = signal(true)
        const html = signal('<b>a</b>')
        const { node, effects } = hRuntime.h('div', {
            title: () => (s() ? 'on' : 'off'),
            'f-show': () => s(),
            'f-html': () => html(),
            'data-k': () => 'constant',
        })
        expect(effects).toHaveLength(3)
        expect(node.getAttribute('data-k')).toBe('constant')
        s(false)
        expect(node.title).toBe('off')
        expect(node.style.display).toBe('none')
        html('<i>b</i>')
        expect(node.innerHTML).toBe('<i>b</i>')
        effects.forEach(disposeEffect)
        s(true)
        expect(node.title).toBe('off')
    })
})

// Generator output for the benchmark row, with each row's effects in one array literal
// (generator.rs, gen_template). Kept verbatim so the runtime is tested against it whichever
// compiler build the suite runs with.
const ROW_BY_ID = `import { h, hText, createComponent, _effect, _batch, hFor, _text, _attr, _template, _insert } from 'fusee/runtime/h.js'

const _tmpl$0 = _template("<tr><td class=\\"col-id\\"> </td><td class=\\"col-label\\"> </td></tr>")
const _tmpl$1 = _template("<table class=\\"table\\"><tbody><!></tbody></table>")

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
        const _$e1 = _text(_$n4, () => String(row().label()), null)
        const _$e2 = _attr(_$r, "class", () => _ctx.isSelected(row().id) ? _ctx.danger : '', null)
        return { node: _$r, effects: [_$e1, _$e2] }
    })(),
        (row) => row().id
    ), _$fx)
        return { node: _$r, effects: _$fx }
    })()
    ]
}`

const ROW_BY_IDENTITY = `import { h, hText, createComponent, _effect, _batch, hFor, _text, _attr, _template, _insert } from 'fusee/runtime/h.js'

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
        const _$e1 = _text(_$n2, () => String(row.id), null)
        const _$e2 = _text(_$n4, () => String(row.label()), null)
        const _$e3 = _attr(_$r, "class", () => _ctx.isSelected(row.id) ? 'danger' : '', null)
        return { node: _$r, effects: [_$e1, _$e2, _$e3] }
    })(),
        (row) => row,
        true
    ), _$fx)
        return { node: _$r, effects: _$fx }
    })()
    ]
}`

describe('rows compiled with one effects array literal', () => {
    for (const [name, code] of [['keyed by id', ROW_BY_ID], ['keyed by identity', ROW_BY_IDENTITY]]) {
        it(`renders, updates, reorders and clears (${name})`, () => {
            const rows = signal([])
            const selectedId = signal(null)
            const isSelected = selector(selectedId)
            const container = document.createElement('div')
            const api = hRuntime.mount(loadModule(code, hRuntime, 'render'), { rows, isSelected, danger: 'danger' }, {}, container)

            let id = 1
            const make = (n) => Array.from({ length: n }, () => ({ id: id++, label: signal(`row ${id - 1}`) }))
            rows(make(5))
            const trs = () => [...container.querySelectorAll('tr')]
            expect(trs().map(tr => tr.textContent)).toEqual(['1row 1', '2row 2', '3row 3', '4row 4', '5row 5'])

            selectedId(2)
            expect(trs().map(tr => tr.className)).toEqual(['', 'danger', '', '', ''])
            selectedId(4)
            expect(trs().map(tr => tr.className)).toEqual(['', '', '', 'danger', ''])

            batch(() => rows()[0].label('changed'))
            expect(trs()[0].textContent).toBe('1changed')

            const list = rows().slice()
            ;[list[1], list[3]] = [list[3], list[1]]
            rows(list)
            expect(trs().map(tr => tr.firstChild.textContent)).toEqual(['1', '4', '3', '2', '5'])

            // A removed row's bindings are disposed: writing its signals touches nothing.
            const removed = rows()[0]
            const removedTr = trs()[0]
            rows(rows().slice(1))
            removed.label('after')
            expect(removedTr.textContent).toBe('1changed')

            rows([])
            expect(trs()).toHaveLength(0)
            api.unmount()
        })
    }
})

describe('components dispose binding nodes', () => {
    it('unmount stops a binding created directly in a compiled render', () => {
        const s = signal('a')
        const Comp = defineCompiledComponent({
            setup: () => ({ s }),
            render: (ctx) => [hRuntime.hText(() => ctx.s())],
        })
        const { render, unmount } = Comp({}, {})
        const container = document.createElement('div')
        render(container)
        expect(container.textContent).toBe('a')
        s('b')
        expect(container.textContent).toBe('b')
        const text = container.firstChild
        unmount()
        s('c')
        expect(text.data).toBe('b')
    })
})
