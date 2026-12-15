import { describe, it, expect, vi } from 'vitest'
import { signal, effect, microEffect, onCleanup, batch } from '../core/signal.js'
import { h, hText, mount } from '../core/h.js'

// Guards for the lean reactive core (performance plan, issue 1 step 1):
// lazy owner sets, shared _clearSubscribers, single-subscriber notify, microEffect bindings.

describe('effect() with lazily created owner sets', () => {
    // An effect's onCleanup callbacks and nested effects belong to the run that created them:
    // they are released before the next run, and when the effect is disposed (see
    // effect-rerun-cleanup.test.js).
    it('runs onCleanup callbacks before a re-run and when the effect is disposed', () => {
        const n = signal(0)
        const log = []
        const stop = effect(() => {
            const v = n()
            onCleanup(() => log.push(`cleanup ${v}`))
        })
        n(1)
        expect(log).toEqual(['cleanup 0'])
        stop()
        expect(log).toEqual(['cleanup 0', 'cleanup 1'])
    })

    it('disposes nested effects when the parent is disposed', () => {
        const inner = signal(0)
        let innerRuns = 0
        const stop = effect(() => {
            effect(() => { inner(); innerRuns++ })
        })
        inner(1)
        expect(innerRuns).toBe(2)
        stop()
        inner(2)
        expect(innerRuns).toBe(2)
    })

    it('disposes an effect that never nested or registered cleanups', () => {
        const n = signal(0)
        let runs = 0
        const stop = effect(() => { n(); runs++ })
        expect(() => stop()).not.toThrow()
        n(1)
        expect(runs).toBe(1)
    })
})

describe('signal subscribers', () => {
    it('notifies a single subscriber once, even though it re-subscribes while running', () => {
        const n = signal(0)
        let runs = 0
        effect(() => { n(); runs++ })
        n(1)
        n(2)
        expect(runs).toBe(3)
    })

    it('notifies every subscriber when there are several', () => {
        const n = signal(0)
        const seen = []
        effect(() => seen.push(`a${n()}`))
        effect(() => seen.push(`b${n()}`))
        n(1)
        expect(seen).toEqual(['a0', 'b0', 'a1', 'b1'])
    })

    it('_clearSubscribers detaches every subscriber of that signal only', () => {
        const a = signal(0)
        const b = signal(0)
        let aRuns = 0, bRuns = 0
        effect(() => { a(); aRuns++ })
        effect(() => { b(); bRuns++ })
        a._clearSubscribers()
        a(1)
        b(1)
        expect(aRuns).toBe(1)
        expect(bRuns).toBe(2)
    })

    it('shares one _clearSubscribers function across signals', () => {
        expect(signal(1)._clearSubscribers).toBe(signal(2)._clearSubscribers)
    })

    it('still defers subscribers inside batch()', () => {
        const n = signal(0)
        let runs = 0
        effect(() => { n(); runs++ })
        batch(() => { n(1); n(2); n(3) })
        expect(runs).toBe(2)
        expect(n()).toBe(3)
    })
})

describe('microEffect()', () => {
    it('warns and stops instead of recursing when it writes its own dependency', () => {
        const n = signal(0)
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        microEffect(() => { n(n() + 1) })
        expect(n()).toBe(1)
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Recursive effect detected'))
        warn.mockRestore()
    })

    it('stops tracking after dispose', () => {
        const n = signal(0)
        let runs = 0
        const stop = microEffect(() => { n(); runs++ })
        stop()
        n(1)
        expect(runs).toBe(1)
    })
})

describe('h() leaf bindings', () => {
    it('updates attribute, class, f-show and f-html bindings, and stops after unmount', () => {
        const title = signal('a')
        const cls = signal('x')
        const shown = signal(true)
        const html = signal('<b>1</b>')
        const container = document.createElement('div')
        const view = mount(() => [
            h('div', {
                title: () => title(),
                class: () => cls(),
                'f-show': () => shown(),
                'f-html': () => html(),
            }),
        ], {}, {}, container)
        const el = container.firstChild

        expect(el.title).toBe('a')
        expect(el.className).toBe('x')
        expect(el.style.display).toBe('')
        expect(el.innerHTML).toBe('<b>1</b>')

        title('b'); cls('y'); shown(false); html('<i>2</i>')
        expect(el.title).toBe('b')
        expect(el.className).toBe('y')
        expect(el.style.display).toBe('none')
        expect(el.innerHTML).toBe('<i>2</i>')

        view.unmount()
        title('c'); cls('z')
        expect(el.title).toBe('b')
        expect(el.className).toBe('y')
    })

    it('keeps text bindings reactive', () => {
        const label = signal('row 1')
        const t = hText(() => label())
        label('row 1 !!!')
        expect(t.node.textContent).toBe('row 1 !!!')
    })
})
