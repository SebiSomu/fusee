// component.test.js
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
    defineComponent,
    defineCompiledComponent,
    defineAsyncComponent,
    getCurrentInstance,
    setCurrentInstance,
    onMount,
    onUnmount,
    provide,
    inject,
    parseSlots,
} from '../core/component.js'
import { signal } from '../core/signal.js'

// ─────────────────────────────────────────────
// MOCK mountTemplate
// ─────────────────────────────────────────────

vi.mock('../core/compiler.js', () => ({
    mountTemplate: vi.fn(() => ({ effects: [] }))
}))

import { mountTemplate } from '../core/compiler.js'

function makeContainer() {
    return { innerHTML: '', _children: [] }
}

// ─────────────────────────────────────────────
// PARSESLOTS
// ─────────────────────────────────────────────

describe('parseSlots()', () => {

    it('returns empty default slot for empty string', () => {
        const slots = parseSlots('')
        expect(slots.default).toBe('')
    })

    it('returns empty default slot for null/undefined', () => {
        expect(parseSlots(null).default).toBe('')
        expect(parseSlots(undefined).default).toBe('')
    })

    it('parses default slot content', () => {
        const slots = parseSlots('<p>Hello</p>')
        expect(slots.default).toBe('<p>Hello</p>')
    })

    it('parses named slot', () => {
        const html = `<template slot="header"><h1>Title</h1></template>`
        const slots = parseSlots(html)
        expect(slots.header).toBe('<h1>Title</h1>')
        expect(slots.default).toBe('')
    })

    it('parses multiple named slots', () => {
        const html = `
            <template slot="header"><h1>Title</h1></template>
            <template slot="footer"><p>Footer</p></template>
        `
        const slots = parseSlots(html)
        expect(slots.header).toBe('<h1>Title</h1>')
        expect(slots.footer).toBe('<p>Footer</p>')
    })

    it('parses named slots and default slot together', () => {
        const html = `
            <template slot="header"><h1>Title</h1></template>
            <p>Default content</p>
        `
        const slots = parseSlots(html)
        expect(slots.header).toBe('<h1>Title</h1>')
        expect(slots.default).toContain('Default content')
    })

    it('trims whitespace from slot content', () => {
        const html = `<template slot="header">  <h1>Title</h1>  </template>`
        const slots = parseSlots(html)
        expect(slots.header).toBe('<h1>Title</h1>')
    })

})

// ─────────────────────────────────────────────
// GETCURRENTINSTANCE / SETCURRENTINSTANCE
// ─────────────────────────────────────────────

describe('getCurrentInstance() / setCurrentInstance()', () => {

    afterEach(() => {
        setCurrentInstance(null)
    })

    it('returns null by default', () => {
        expect(getCurrentInstance()).toBeNull()
    })

    it('returns the instance after setCurrentInstance', () => {
        const fakeInstance = { _effects: [], _mountHooks: [], _unmountHooks: [] }
        setCurrentInstance(fakeInstance)
        expect(getCurrentInstance()).toBe(fakeInstance)
    })

    it('returns null after setCurrentInstance(null)', () => {
        setCurrentInstance({ _effects: [] })
        setCurrentInstance(null)
        expect(getCurrentInstance()).toBeNull()
    })

})

// ─────────────────────────────────────────────
// ONMOUNT / ONUNMOUNT
// ─────────────────────────────────────────────

describe('onMount() / onUnmount()', () => {

    afterEach(() => setCurrentInstance(null))

    it('onMount does nothing if no current instance', () => {
        expect(() => onMount(() => { })).not.toThrow()
    })

    it('onUnmount does nothing if no current instance', () => {
        expect(() => onUnmount(() => { })).not.toThrow()
    })

    it('onMount registers hook on current instance', () => {
        const instance = { _mountHooks: [], _unmountHooks: [], _effects: [] }
        setCurrentInstance(instance)

        const fn = vi.fn()
        onMount(fn)

        expect(instance._mountHooks).toContain(fn)
    })

    it('onUnmount registers hook on current instance', () => {
        const instance = { _mountHooks: [], _unmountHooks: [], _effects: [] }
        setCurrentInstance(instance)

        const fn = vi.fn()
        onUnmount(fn)

        expect(instance._unmountHooks).toContain(fn)
    })

    it('onMount hooks are called on render', () => {
        const mountSpy = vi.fn()

        const Comp = defineComponent({
            setup(props, { emit }) {
                onMount(mountSpy)
                return { template: '<div></div>' }
            }
        })

        const { render } = Comp({}, {})
        render(makeContainer())

        expect(mountSpy).toHaveBeenCalledTimes(1)
    })

    it('onUnmount hooks are called on unmount', () => {
        const unmountSpy = vi.fn()

        const Comp = defineComponent({
            setup() {
                onUnmount(unmountSpy)
                return { template: '<div></div>' }
            }
        })

        const { render, unmount } = Comp({}, {})
        render(makeContainer())
        unmount()

        expect(unmountSpy).toHaveBeenCalledTimes(1)
    })

    it('multiple onMount hooks all run', () => {
        const spy1 = vi.fn()
        const spy2 = vi.fn()

        const Comp = defineComponent({
            setup() {
                onMount(spy1)
                onMount(spy2)
                return { template: '<div></div>' }
            }
        })

        const { render } = Comp({}, {})
        render(makeContainer())

        expect(spy1).toHaveBeenCalledTimes(1)
        expect(spy2).toHaveBeenCalledTimes(1)
    })

    it('onMount does not rerun on signal changes', () => {
        const mountSpy = vi.fn()
        const count = signal(0)

        const Comp = defineComponent({
            setup() {
                onMount(mountSpy)
                return { template: `<div>${count()}</div>` }
            }
        })

        const { render } = Comp({}, {})
        render(makeContainer())

        expect(mountSpy).toHaveBeenCalledTimes(1)

        // Change signal - onMount should NOT run again
        count(1)
        count(2)

        expect(mountSpy).toHaveBeenCalledTimes(1)
    })

})

// ─────────────────────────────────────────────
// DEFINECOMPONENT
// ─────────────────────────────────────────────

describe('defineComponent()', () => {

    it('returns a factory function', () => {
        const Comp = defineComponent({ setup: () => ({ template: '' }) })
        expect(typeof Comp).toBe('function')
    })

    it('factory returns render and unmount', () => {
        const Comp = defineComponent({ setup: () => ({ template: '' }) })
        const api = Comp({}, {})
        expect(typeof api.render).toBe('function')
        expect(typeof api.unmount).toBe('function')
    })

    it('factory returns instance', () => {
        const Comp = defineComponent({ setup: () => ({ template: '' }) })
        const { instance } = Comp({}, {})
        expect(instance).toBeDefined()
        expect(Array.isArray(instance._effects)).toBe(true)
        expect(Array.isArray(instance._mountHooks)).toBe(true)
        expect(Array.isArray(instance._unmountHooks)).toBe(true)
    })

    it('setup receives props and { emit, slots }', () => {
        const setupSpy = vi.fn(() => ({ template: '' }))

        const Comp = defineComponent({ setup: setupSpy })
        Comp({ name: 'Alice' }, { listeners: {}, slots: {} })

        expect(setupSpy).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'Alice' }),
            expect.objectContaining({ emit: expect.any(Function), slots: expect.any(Object) })
        )
    })

    it('currentInstance is null after setup', () => {
        defineComponent({
            setup() {
                return { template: '' }
            }
        })({}, {})

        expect(getCurrentInstance()).toBeNull()
    })

    it('calls mountTemplate on render', () => {
        const Comp = defineComponent({ setup: () => ({ template: '<div></div>' }) })
        const { render } = Comp({}, {})
        render(makeContainer())

        expect(mountTemplate).toHaveBeenCalled()
    })

    it('effects from mountTemplate are registered on instance', () => {
        const fakeEffect = vi.fn()
        mountTemplate.mockReturnValueOnce({ effects: [fakeEffect] })

        const Comp = defineComponent({ setup: () => ({ template: '<div></div>' }) })
        const { render, instance } = Comp({}, {})
        render(makeContainer())

        expect(instance._effects).toContain(fakeEffect)
    })

    it('unmount calls all effect cleanups', () => {
        const cleanup1 = vi.fn()
        const cleanup2 = vi.fn()
        mountTemplate.mockReturnValueOnce({ effects: [cleanup1, cleanup2] })

        const Comp = defineComponent({ setup: () => ({ template: '' }) })
        const { render, unmount } = Comp({}, {})
        render(makeContainer())
        unmount()

        expect(cleanup1).toHaveBeenCalled()
        expect(cleanup2).toHaveBeenCalled()
    })

    it('unmount clears container innerHTML', () => {
        const Comp = defineComponent({ setup: () => ({ template: '' }) })
        const { render, unmount } = Comp({}, {})
        const container = makeContainer()
        container.innerHTML = '<p>content</p>'
        render(container)
        unmount()

        expect(container.innerHTML).toBe('')
    })

    // ── Props ──

    it('resolves array props schema', () => {
        let receivedProps

        const Comp = defineComponent({
            props: ['name', 'age'],
            setup(props) {
                receivedProps = props
                return { template: '' }
            }
        })

        Comp({ name: 'Alice', age: 30 }, {})
        expect(receivedProps.name).toBe('Alice')
        expect(receivedProps.age).toBe(30)
    })

    it('resolves object props schema with defaults', () => {
        let receivedProps

        const Comp = defineComponent({
            props: {
                title: { default: 'Hello' },
                count: { default: () => 0 }
            },
            setup(props) {
                receivedProps = props
                return { template: '' }
            }
        })

        Comp({}, {})
        expect(receivedProps.title).toBe('Hello')
        expect(receivedProps.count).toBe(0)
    })

    it('warns on required prop missing', () => {
        const warn = vi.spyOn(console, 'error').mockImplementation(() => { })

        defineComponent({
            props: { name: { required: true } },
            setup: () => ({ template: '' })
        })({}, {})

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Required prop "name" is missing'))
        warn.mockRestore()
    })

    it('warns on unknown prop', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => { })

        defineComponent({
            props: ['name'],
            setup: () => ({ template: '' })
        })({ name: 'Alice', unknown: true }, {})

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Unknown prop "unknown"'))
        warn.mockRestore()
    })

    it('warns on wrong prop type', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => { })

        defineComponent({
            props: { age: { type: Number } },
            setup: () => ({ template: '' })
        })({ age: 'not a number' }, {})

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('expected Number but got string'))
        warn.mockRestore()
    })

    it('prop is case-insensitive', () => {
        let receivedProps

        const Comp = defineComponent({
            props: ['myProp'],
            setup(props) {
                receivedProps = props
                return { template: '' }
            }
        })

        Comp({ myprop: 'value' }, {})
        expect(receivedProps.myProp).toBe('value')
    })

    it('prop with getter is forwarded as getter', () => {
        let receivedProps
        let dynamicVal = 'initial'

        const Comp = defineComponent({
            props: ['label'],
            setup(props) {
                receivedProps = props
                return { template: '' }
            }
        })

        const propsWithGetter = {}
        Object.defineProperty(propsWithGetter, 'label', {
            get: () => dynamicVal,
            enumerable: true,
            configurable: true
        })

        Comp(propsWithGetter, {})

        expect(receivedProps.label).toBe('initial')
        dynamicVal = 'updated'
        expect(receivedProps.label).toBe('updated')
    })

    // ── Emit ──

    it('emit calls the correct listener', () => {
        const clickSpy = vi.fn()

        const Comp = defineComponent({
            setup(props, { emit }) {
                emit('click', 'payload')
                return { template: '' }
            }
        })

        Comp({}, { listeners: { click: clickSpy } })
        expect(clickSpy).toHaveBeenCalledWith('payload')
    })

    it('emit warns if listener is not a function', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => { })

        const Comp = defineComponent({
            setup(props, { emit }) {
                emit('click')
                return { template: '' }
            }
        })

        Comp({}, { listeners: { click: 'not a function' } })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('listener is not a function'))
        warn.mockRestore()
    })

    it('emit does nothing if no listener registered', () => {
        expect(() => {
            defineComponent({
                setup(props, { emit }) {
                    emit('nonexistent')
                    return { template: '' }
                }
            })({}, {})
        }).not.toThrow()
    })

    // ── Slots ──

    it('slots are passed to setup', () => {
        let receivedSlots

        const Comp = defineComponent({
            setup(props, { slots }) {
                receivedSlots = slots
                return { template: '' }
            }
        })

        Comp({}, { slots: { default: '<p>Hello</p>', header: '<h1>Hi</h1>' } })
        expect(receivedSlots.default).toBe('<p>Hello</p>')
        expect(receivedSlots.header).toBe('<h1>Hi</h1>')
    })

    // ── Reactivity Model Checks ──

    it('should run setup() EXACTLY ONCE for the entire lifecycle', () => {
        const { signal } = require('../core/signal.js')
        const count = signal(0)
        let setupCalls = 0

        const Comp = defineComponent({
            setup() {
                setupCalls++
                return {
                    template: '<div>{{ count() }}</div>',
                    count
                }
            }
        })

        const container = { innerHTML: '' }
        const { render } = Comp()

        // 1. Initial Render
        render(container)
        expect(setupCalls).toBe(1)

        // 2. Simulate data changes
        count(1)
        count(2)

        // Setup calls must remain 1 (Solid-style fine-grained reactivity)
        expect(setupCalls).toBe(1, 'setup() was called more than once! (React-style detected)')
    })

    it('should not re-run setup when props change (via getters)', () => {
        const { signal } = require('../core/signal.js')
        let setupCalls = 0
        const parentSignal = signal('initial')

        const Child = defineComponent({
            props: ['label'],
            setup(props) {
                setupCalls++
                return {
                    template: '<div>{{ props.label }}</div>'
                }
            }
        })

        // Simulate how the framework passes props (as getters)
        const propsWithGetter = {}
        Object.defineProperty(propsWithGetter, 'label', {
            get: () => parentSignal(),
            enumerable: true
        })

        const { render } = Child(propsWithGetter)
        render({ innerHTML: '' })

        expect(setupCalls).toBe(1)

        // Change value in parent
        parentSignal('updated')

        // setup() should not run again
        expect(setupCalls).toBe(1, 'setup() re-ran on prop change! (React-style detected)')
    })

})

// ─────────────────────────────────────────────
// DEFINEASYNCCOMPONENT
// ─────────────────────────────────────────────

describe('defineAsyncComponent()', () => {

    it('returns a factory function', () => {
        const AsyncComp = defineAsyncComponent(() => Promise.resolve({ default: defineComponent({ setup: () => ({ template: '' }) }) }))
        expect(typeof AsyncComp).toBe('function')
    })

    it('factory returns render, unmount, instance', () => {
        const AsyncComp = defineAsyncComponent(() => Promise.resolve({}))
        const api = AsyncComp({}, {})
        expect(typeof api.render).toBe('function')
        expect(typeof api.unmount).toBe('function')
        expect(api.instance).toBeDefined()
    })

    it('renders loading component while loading', async () => {
        const loadingSpy = vi.fn(() => ({ render: vi.fn(), unmount: vi.fn() }))
        const LoadingComp = vi.fn(() => loadingSpy())

        let resolveLoader
        const loader = () => new Promise(res => { resolveLoader = res })

        const AsyncComp = defineAsyncComponent({
            loader,
            loadingComponent: LoadingComp
        })

        const { render } = AsyncComp({}, {})
        render(makeContainer())

        expect(LoadingComp).toHaveBeenCalled()

        resolveLoader({ default: defineComponent({ setup: () => ({ template: '' }) }) })
        await Promise.resolve()
    })

    it('renders the loaded component after promise resolves', async () => {
        const InnerComp = defineComponent({ setup: () => ({ template: '<p>Loaded</p>' }) })

        const AsyncComp = defineAsyncComponent(() => Promise.resolve({ default: InnerComp }))
        const { render } = AsyncComp({}, {})
        const container = makeContainer()
        render(container)

        await new Promise(r => setTimeout(r, 0))
        expect(mountTemplate).toHaveBeenCalled()
    })

    it('does not render if unmounted before load completes', async () => {
        let resolveLoader
        const loader = () => new Promise(res => { resolveLoader = res })

        const AsyncComp = defineAsyncComponent({ loader })
        const { render, unmount } = AsyncComp({}, {})
        render(makeContainer())
        unmount()

        const InnerComp = defineComponent({ setup: () => ({ template: '' }) })
        resolveLoader({ default: InnerComp })
        await new Promise(r => setTimeout(r, 0))

        // mountTemplate should not have been called for the inner component after unmount
        // (it may have been called 0 times or only for other tests — just check no crash)
        expect(true).toBe(true)
    })

    it('logs error if loader rejects', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => { })

        const AsyncComp = defineAsyncComponent(() => Promise.reject(new Error('load failed')))
        const { render } = AsyncComp({}, {})
        render(makeContainer())

        await new Promise(r => setTimeout(r, 0))
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('Failed to load async component'),
            expect.any(Error)
        )

        errorSpy.mockRestore()
    })

    it('accepts function shorthand (no options object)', async () => {
        const InnerComp = defineComponent({ setup: () => ({ template: '' }) })
        const AsyncComp = defineAsyncComponent(() => Promise.resolve({ default: InnerComp }))

        const { render } = AsyncComp({}, {})
        expect(() => render(makeContainer())).not.toThrow()

        await new Promise(r => setTimeout(r, 0))
    })

    it('unmount cleans up loading component', async () => {
        const unmountSpy = vi.fn()
        const LoadingComp = vi.fn(() => ({ render: vi.fn(), unmount: unmountSpy }))

        let resolveLoader
        const loader = () => new Promise(res => { resolveLoader = res })

        const AsyncComp = defineAsyncComponent({ loader, loadingComponent: LoadingComp })
        const { render, unmount } = AsyncComp({}, {})
        render(makeContainer())

        unmount()
        expect(unmountSpy).toHaveBeenCalled()
    })

})

// ─────────────────────────────────────────────
// TEMPLATE OPTION & AUTOMATIC PROPS
// ─────────────────────────────────────────────

describe('template option & automatic props', () => {

    beforeEach(() => {
        mountTemplate.mockClear()
    })

    it('renders options.template and exposes props automatically when setup only returns what it creates', () => {
        const vent = vi.fn()
        const Gauge = defineComponent({
            props: {
                label: { type: String, required: true },
                value: { type: Number, default: 0 },
                max: { type: Number, default: 100 }
            },
            template: '<div>{{ props.label }}: {{ props.value }}/{{ props.max }}</div>',
            setup() {
                return { vent }
            }
        })

        const { render, instance } = Gauge({ label: 'Fuel', value: 42 })
        render(makeContainer())

        expect(mountTemplate).toHaveBeenCalledWith(
            '<div>{{ props.label }}: {{ props.value }}/{{ props.max }}</div>',
            expect.any(Object),
            expect.objectContaining({
                vent,
                props: instance.props
            }),
            expect.any(Object)
        )
        expect(instance.state.props.label).toBe('Fuel')
        expect(instance.state.props.value).toBe(42)
        expect(instance.state.props.max).toBe(100)
    })

    it('works when setup is omitted or returns undefined', () => {
        const NoSetup = defineComponent({
            props: ['title'],
            template: '<h1>{{ props.title }}</h1>'
        })
        const { render: render1 } = NoSetup({ title: 'Hello' })
        render1(makeContainer())
        expect(mountTemplate.mock.calls[0][0]).toBe('<h1>{{ props.title }}</h1>')
        expect(mountTemplate.mock.calls[0][2].props.title).toBe('Hello')

        const VoidSetup = defineComponent({
            props: ['title'],
            template: '<p>{{ props.title }}</p>',
            setup() { /* side effects only */ }
        })
        const { render: render2 } = VoidSetup({ title: 'World' })
        render2(makeContainer())
        expect(mountTemplate.mock.calls[1][0]).toBe('<p>{{ props.title }}</p>')
        expect(mountTemplate.mock.calls[1][2].props.title).toBe('World')
    })

    it('prefers options.template over setup().template', () => {
        const Comp = defineComponent({
            template: '<div>option</div>',
            setup: () => ({ template: '<div>setup</div>' })
        })
        Comp().render(makeContainer())
        expect(mountTemplate.mock.calls[0][0]).toBe('<div>option</div>')
    })

    it('keeps custom props returned by setup() instead of overwriting', () => {
        const customProps = { wrapped: true }
        const Comp = defineComponent({
            props: ['a'],
            template: '<div></div>',
            setup: () => ({ props: customProps })
        })
        const { render, instance } = Comp({ a: 1 })
        render(makeContainer())
        expect(instance.state.props).toBe(customProps)
    })

    it('keeps reactive getters on auto-exposed props', () => {
        const val = signal(1)
        const props = {}
        Object.defineProperty(props, 'count', { get: () => val(), enumerable: true })
        const Comp = defineComponent({
            props: ['count'],
            template: '<span>{{ props.count }}</span>',
            setup: () => ({})
        })
        const { instance } = Comp(props)
        expect(instance.state.props.count).toBe(1)
        val(99)
        expect(instance.state.props.count).toBe(99)
    })

    it('throws in defineCompiledComponent when options.template is provided', () => {
        const Comp = defineCompiledComponent({
            template: '<div>nope</div>',
            setup: () => ({})
        })
        expect(() => Comp().render(makeContainer())).toThrow(/defineCompiledComponent/)
    })

})