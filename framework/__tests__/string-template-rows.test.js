import { describe, it, expect, afterEach, vi } from 'vitest'
import { mountTemplate } from '../core/compiler.js'
import { directive } from '../core/directives.js'
import { defineComponent } from '../core/component.js'
import { signal } from '../core/signal.js'
import { buildPlan, NEEDS_CUSTOM, NEEDS_SNAPSHOT, PROBE } from '../core/template-plan.js'

// Weak area 1 of PERFORMANCE_PLAN_2: string-template f-for rows are compiled from a plan
// scanned once from the row template, instead of probing every node of every clone. These
// cover the node shapes the plan has to get right, in rows and outside them.

afterEach(() => vi.restoreAllMocks())

function mount(template, context, components = {}) {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const { effects } = mountTemplate(template, container, context, components)
    return { container, effects, html: () => container.innerHTML }
}

const rowsOf = (...labels) => signal(labels.map((label, i) => ({ id: i + 1, label })))

describe('rows built from a plan', () => {
    it('renders text, attribute and class bindings of every row', () => {
        const rows = rowsOf('a', 'b', 'c')
        const selected = signal(2)
        const { container } = mount(
            `<ul><li f-for="row in rows" :key="row.id" :title="row.label"
                :class="selected() === row.id ? 'on' : ''">#{{ row.id }} {{ row.label }}</li></ul>`,
            { rows, selected }
        )
        const items = [...container.querySelectorAll('li')]
        expect(items.map(li => li.textContent)).toEqual(['#1 a', '#2 b', '#3 c'])
        expect(items.map(li => li.title)).toEqual(['a', 'b', 'c'])
        expect(items.map(li => li.className)).toEqual(['', 'on', ''])

        selected(3)
        expect(items.map(li => li.className)).toEqual(['', '', 'on'])
    })

    it('keeps interpolation inside nested elements and attributes', () => {
        const rows = rowsOf('a', 'b')
        const { container } = mount(
            `<table><tbody><tr f-for="row in rows" :key="row.id">
                <td data-id="row-{{ row.id }}"><span>{{ row.label }}</span></td>
                <td><em>static</em></td>
            </tr></tbody></table>`,
            { rows }
        )
        expect([...container.querySelectorAll('td[data-id]')].map(td => td.dataset.id)).toEqual(['row-1', 'row-2'])
        expect([...container.querySelectorAll('span')].map(s => s.textContent)).toEqual(['a', 'b'])
        expect(container.querySelectorAll('em').length).toBe(2)
    })

    it('runs events, f-show, f-text and f-html inside a row', () => {
        const rows = rowsOf('a', 'b')
        const picked = []
        const { container } = mount(
            `<ul><li f-for="row in rows" :key="row.id">
                <button @click="pick(row.id)">pick</button>
                <i f-show="row.id === 1">one</i>
                <s f-text="row.label"></s>
                <u f-html="'<b>' + row.label + '</b>'"></u>
            </li></ul>`,
            { rows, pick: (id) => picked.push(id) }
        )
        container.querySelectorAll('button')[1].click()
        expect(picked).toEqual([2])
        expect([...container.querySelectorAll('i')].map(i => i.style.display)).toEqual(['', 'none'])
        expect([...container.querySelectorAll('s')].map(s => s.textContent)).toEqual(['a', 'b'])
        expect(container.querySelectorAll('u b').length).toBe(2)
    })

    it('runs f-if groups inside a row, and the siblings after them', () => {
        const rows = signal([{ id: 1, n: 1 }, { id: 2, n: 2 }, { id: 3, n: 3 }])
        const { container } = mount(
            `<ul><li f-for="row in rows" :key="row.id">
                <b f-if="row.n === 1">one</b>
                <b f-elif="row.n === 2">two</b>
                <b f-else>many</b>
                <em>after</em>
            </li></ul>`,
            { rows }
        )
        expect([...container.querySelectorAll('li b')].map(b => b.textContent)).toEqual(['one', 'two', 'many'])
        expect(container.querySelectorAll('li em').length).toBe(3)
    })

    it('runs a nested f-for inside a row', () => {
        const rows = signal([{ id: 1, tags: ['x', 'y'] }, { id: 2, tags: ['z'] }])
        const { container } = mount(
            `<ul><li f-for="row in rows" :key="row.id"><span f-for="tag in row.tags">{{ tag }}</span></li></ul>`,
            { rows }
        )
        expect([...container.querySelectorAll('li')].map(li => li.textContent)).toEqual(['xy', 'z'])
    })

    it('mounts a component inside a row', () => {
        const Badge = defineComponent({
            props: { label: String },
            setup: (props) => ({ props, template: '<span class="badge">{{ props.label }}</span>' })
        })
        const rows = rowsOf('a', 'b')
        const { container } = mount(
            `<ul><li f-for="row in rows" :key="row.id"><Badge :label="row.label" /></li></ul>`,
            { rows },
            { Badge }
        )
        expect([...container.querySelectorAll('.badge')].map(b => b.textContent)).toEqual(['a', 'b'])
    })

    it('runs a custom directive on every row, and on a node under it', () => {
        const mounted = []
        directive('mark', { mounted: (el, binding) => { mounted.push(binding.value); el.dataset.mark = binding.value } })
        const rows = rowsOf('a', 'b')
        const { container } = mount(
            `<ul><li f-for="row in rows" :key="row.id" f-mark="row.label"><span f-mark="row.id"></span></li></ul>`,
            { rows }
        )
        expect(mounted).toEqual(['a', 1, 'b', 2])
        expect([...container.querySelectorAll('li')].map(li => li.dataset.mark)).toEqual(['a', 'b'])
        expect([...container.querySelectorAll('span')].map(s => s.dataset.mark)).toEqual(['1', '2'])
    })

    it('strips f-cloak and wires f-link inside a row', () => {
        const rows = rowsOf('a', 'b')
        const { container } = mount(
            `<ul><li f-for="row in rows" :key="row.id" f-cloak><a f-link href="/x">{{ row.label }}</a></li></ul>`,
            { rows }
        )
        expect(container.querySelector('[f-cloak]')).toBe(null)
        expect(container.querySelector('[f-link]')).toBe(null)
        expect([...container.querySelectorAll('a')].map(a => a.textContent)).toEqual(['a', 'b'])
    })

    it('compiles f-once inside a row and stops updating it', () => {
        const rows = signal([{ id: 1, label: signal('a') }])
        const { container } = mount(
            `<ul><li f-for="row in rows" :key="row.id"><b f-once>{{ row.label() }}</b></li></ul>`,
            { rows }
        )
        expect(container.querySelector('b').textContent).toBe('a')
        rows()[0].label('changed')
        expect(container.querySelector('b').textContent).toBe('a')
    })

    it('renders a row whose markup is entirely static', () => {
        const rows = rowsOf('a', 'b', 'c')
        const { container } = mount(`<ul><li f-for="row in rows" :key="row.id"><span>-</span></li></ul>`, { rows })
        expect(container.querySelectorAll('li span').length).toBe(3)
    })

    it('keys rows by identity and by id, and reuses rows across changes', () => {
        for (const key of ['row', 'row.id']) {
            const rows = rowsOf('a', 'b', 'c')
            const { container } = mount(`<ul><li f-for="row in rows" :key="${key}">{{ row.label }}</li></ul>`, { rows })
            const first = container.querySelector('li')
            rows([rows()[2], rows()[1], rows()[0]])
            expect([...container.querySelectorAll('li')].map(li => li.textContent)).toEqual(['c', 'b', 'a'])
            expect(container.querySelectorAll('li')[2]).toBe(first)
        }
    })

    it('tracks index and object keys', () => {
        const items = signal({ a: 1, b: 2 })
        const { container } = mount(
            `<ul><li f-for="(value, name, i) in items" :key="name">{{ i }}:{{ name }}={{ value }}</li></ul>`,
            { items }
        )
        expect([...container.querySelectorAll('li')].map(li => li.textContent)).toEqual(['0:a=1', '1:b=2'])
    })
})

describe('the plan itself', () => {
    const planOf = (html) => {
        const host = document.createElement('div')
        host.innerHTML = html
        return buildPlan(host.firstChild)
    }

    it('is empty for markup that needs nothing', () => {
        expect(planOf('<div><span>text</span></div>')).toBe(null)
        expect(planOf('<div title="static"></div>')).toBe(null)
    })

    it('treats an unknown f-* attribute as a custom directive and probes its children', () => {
        const plan = planOf('<div f-tooltip.top="x"><span>{{ y }}</span></div>')
        expect(plan.flags & NEEDS_CUSTOM).toBeTruthy()
        expect(plan.children).toBe(PROBE)
    })

    it('asks for a child snapshot only when a child can move its siblings', () => {
        expect(planOf('<div><b>{{ a }}</b><i>{{ b }}</i></div>').flags & NEEDS_SNAPSHOT).toBe(0)
        expect(planOf('<div><b f-if="a">x</b><i>y</i></div>').flags & NEEDS_SNAPSHOT).toBeTruthy()
    })
})
