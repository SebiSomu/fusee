import { describe, it, expect, afterEach, vi } from 'vitest'
import * as hRuntime from '../core/h.js'
import { compile } from '../core/compiler/main-compiler.js'
import { signal } from '../core/signal.js'
import { registerDelegatedEvent, createEventHandler, needsHandlerState } from '../core/event-delegation.js'

// Issue 6: delegated handlers are stored on the elements, so a dispatch reads one property per
// node of the event path, whatever the number of handlers; timer state only where needed.

afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    document.body.innerHTML = ''
})

function loadRender(code) {
    const body = code
        .replace(/^import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/m, (_, n) => `const {${n}} = __runtime;`)
        .replace(/export\s+function\s+render/, 'function render')
    return new Function('__runtime', `${body}\nreturn render`)(hRuntime)
}

const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }))

describe('delegated dispatch', () => {
    it('runs only the clicked row\'s handler in a 1,000-row table, with the right row', () => {
        const rows = signal(Array.from({ length: 1000 }, (_, i) => ({ id: i })))
        const picked = []
        const container = document.createElement('div')
        document.body.appendChild(container)
        const render = loadRender(compile('<table><tbody><tr f-for="r in rows" :key="r.id"><td><a :data-id="r.id" @click="pick">{{ r.id }}</a></td></tr></tbody></table>').code)
        hRuntime.mount(render, { rows, pick: (e) => picked.push(Number(e.target.dataset.id)) }, {}, container)
        click(container.querySelectorAll('a')[500])
        click(container.querySelectorAll('a')[3])
        expect(picked).toEqual([500, 3])
    })

    it('stores handlers on the element, one property per event type', () => {
        const el = document.createElement('button')
        document.body.appendChild(el)
        const stop = registerDelegatedEvent(el, 'click', () => {})
        const fuseeKeys = () => Object.getOwnPropertySymbols(el).filter(k => k.description.startsWith('fusee'))
        const keys = fuseeKeys()
        expect(keys.map(k => k.description)).toEqual(['fusee.on.click'])
        expect(typeof el[keys[0]]).toBe('function')
        stop()
        expect(el[keys[0]]).toBe(undefined)
    })

    it('runs inner handlers before outer ones, and one element\'s handlers in registration order', () => {
        const outer = document.createElement('div')
        const inner = document.createElement('span')
        outer.appendChild(inner)
        document.body.appendChild(outer)
        const log = []
        registerDelegatedEvent(outer, 'click', () => log.push('outer'))
        registerDelegatedEvent(inner, 'click', () => log.push('inner 1'))
        registerDelegatedEvent(inner, 'click', () => log.push('inner 2'))
        click(inner)
        expect(log).toEqual(['inner 1', 'inner 2', 'outer'])
    })

    it('does not run a handler removed during the dispatch, as addEventListener does', () => {
        const el = document.createElement('button')
        document.body.appendChild(el)
        const log = []
        let stopB
        const stopA = registerDelegatedEvent(el, 'click', () => { log.push('a'); stopA(); stopB() })
        stopB = registerDelegatedEvent(el, 'click', () => log.push('b'))
        click(el)
        click(el)
        expect(log).toEqual(['a'])
    })

    it('has an idempotent cleanup and removes the document listener with the last handler', () => {
        const remove = vi.spyOn(document, 'removeEventListener')
        const a = document.createElement('i')
        const b = document.createElement('b')
        document.body.append(a, b)
        let calls = 0
        const stopA = registerDelegatedEvent(a, 'dblclick', () => calls++)
        const stopB = registerDelegatedEvent(b, 'dblclick', () => calls++)
        stopA()
        stopA()
        expect(remove.mock.calls.filter(([t]) => t === 'dblclick').length).toBe(0)
        b.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
        expect(calls).toBe(1)
        stopB()
        expect(remove.mock.calls.filter(([t]) => t === 'dblclick').length).toBe(1)
        b.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
        expect(calls).toBe(1)
    })

    it('handles the same function registered twice as two handlers', () => {
        const el = document.createElement('button')
        document.body.appendChild(el)
        let calls = 0
        const fn = () => calls++
        const stop1 = registerDelegatedEvent(el, 'click', fn)
        registerDelegatedEvent(el, 'click', fn)
        click(el)
        expect(calls).toBe(2)
        stop1()
        click(el)
        expect(calls).toBe(3)
    })
})

describe('modifiers', () => {
    it('allocates timer state only for debounce and throttle', () => {
        expect(needsHandlerState([])).toBe(false)
        expect(needsHandlerState(['prevent', 'enter'])).toBe(false)
        expect(needsHandlerState(['debounce', '100ms'])).toBe(true)
        expect(needsHandlerState(['throttle'])).toBe(true)
    })

    it('runs a plain handler batched: an effect reading both signals runs once per click', () => {
        const a = signal(0)
        const b = signal(0)
        let runs = 0
        const container = document.createElement('div')
        document.body.appendChild(container)
        const render = loadRender(compile('<button @click="both" :title="a() + \'-\' + b()">x</button>').code)
        hRuntime.mount(render, { a, b, both: () => { a(a() + 1); b(b() + 1) } }, {}, container)
        const button = container.querySelector('button')
        const seen = []
        const observer = new MutationObserver(() => { runs++; seen.push(button.title) })
        observer.observe(button, { attributes: true })
        click(button)
        return Promise.resolve().then(() => {
            expect(button.title).toBe('1-1')
            // One title write for both signal writes: no intermediate '1-0'.
            expect(seen).toEqual(['1-1'])
            expect(runs).toBe(1)
            observer.disconnect()
        })
    })

    it('debounces, and the cleanup cancels a pending call', () => {
        vi.useFakeTimers()
        const el = document.createElement('input')
        document.body.appendChild(el)
        let calls = 0
        const state = { timeoutId: null, throttleTimeoutId: null, lastRun: 0 }
        const handler = createEventHandler(() => calls++, ['debounce', '100ms'], null, null, state)
        const stop = registerDelegatedEvent(el, 'input', handler, { handlerState: state })
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('input', { bubbles: true }))
        vi.advanceTimersByTime(150)
        expect(calls).toBe(1)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        stop()
        vi.advanceTimersByTime(150)
        expect(calls).toBe(1)
    })

    it('throttles', () => {
        vi.useFakeTimers()
        let calls = 0
        const handler = createEventHandler(() => calls++, ['throttle', '100ms'], null, null, null)
        handler(new MouseEvent('click'))
        handler(new MouseEvent('click'))
        expect(calls).toBe(1)
        vi.advanceTimersByTime(150)
        expect(calls).toBe(2)
    })

    it('applies prevent, self and key modifiers', () => {
        const outer = document.createElement('div')
        const inner = document.createElement('span')
        outer.appendChild(inner)
        document.body.appendChild(outer)
        const log = []
        const prevent = createEventHandler(() => log.push('prevent'), ['prevent'], null, null)
        const event = new MouseEvent('click', { bubbles: true, cancelable: true })
        prevent(event)
        expect(event.defaultPrevented).toBe(true)

        const self = createEventHandler(() => log.push('self'), ['self'], null, null)
        outer.addEventListener('click', self)
        inner.click()
        outer.click()
        expect(log).toEqual(['prevent', 'self'])

        const enter = createEventHandler(() => log.push('enter'), ['enter'], null, null)
        enter(new KeyboardEvent('keydown', { key: 'a' }))
        enter(new KeyboardEvent('keydown', { key: 'Enter' }))
        expect(log).toEqual(['prevent', 'self', 'enter'])
    })
})
