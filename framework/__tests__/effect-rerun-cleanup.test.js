import { describe, it, expect, vi, afterEach } from 'vitest'
import v8 from 'node:v8'
import vm from 'node:vm'
import { signal, effect, microEffect, onCleanup, watch, batch, untrack } from '../core/signal.js'
import { mountTemplate } from '../core/compiler.js'

// Correctness issue 3 of PERFORMANCE_PLAN_2: an effect that re-runs now releases what its
// last run created first: nested effects are disposed and onCleanup callbacks run. Before,
// both waited until the effect itself was disposed, so nested effects piled up on each run.

afterEach(() => vi.restoreAllMocks())

let gc = null
try {
    v8.setFlagsFromString('--expose_gc')
    gc = vm.runInNewContext('gc')
} catch { /* the GC test fails on its own check below */ }
const collect = async () => {
    // A WeakRef's target stays alive until the current job ends.
    await new Promise(r => setTimeout(r, 0))
    gc()
    await new Promise(r => setTimeout(r, 0))
    gc()
}

describe('an effect re-running', () => {
    it('disposes the nested effects of its last run', () => {
        const outer = signal(0)
        const inner = signal(0)
        let innerRuns = 0
        effect(() => {
            outer()
            effect(() => { inner(); innerRuns++ })
        })
        outer(1)
        outer(2)
        expect(innerRuns).toBe(3)       // one first run per outer run
        innerRuns = 0
        inner(1)
        expect(innerRuns).toBe(1)       // only the inner effect of the last run is alive
    })

    it('runs the onCleanup callbacks of its last run, with that run\'s values', () => {
        const n = signal(0)
        const log = []
        effect(() => {
            const v = n()
            log.push(`run ${v}`)
            onCleanup(() => log.push(`cleanup ${v}`))
        })
        n(1)
        n(2)
        expect(log).toEqual(['run 0', 'cleanup 0', 'run 1', 'cleanup 1', 'run 2'])
    })

    it('disposes nested effects before running onCleanup callbacks', () => {
        const n = signal(0)
        const log = []
        effect(() => {
            n()
            effect(() => onCleanup(() => log.push('inner')))
            onCleanup(() => log.push('outer'))
        })
        n(1)
        expect(log).toEqual(['inner', 'outer'])
    })

    it('does not track signals read in a cleanup, nor own effects created in one', () => {
        const n = signal(0)
        const other = signal(0)
        let runs = 0
        let madeInCleanup = 0
        let stopMade = null
        effect(() => {
            n()
            runs++
            onCleanup(() => {
                other()
                if (stopMade === null) stopMade = effect(() => { other(); madeInCleanup++ })
            })
        })
        n(1)
        expect(runs).toBe(2)
        other(1)
        expect(runs).toBe(2)            // the cleanup's read did not subscribe the effect
        n(2)                            // the effect made in the cleanup is not owned by it
        other(2)
        expect(madeInCleanup).toBe(3)
        stopMade()
    })

    it('keeps nested effects for as long as the effect does not re-run', () => {
        const unrelated = signal(0)
        const inner = signal(0)
        let innerRuns = 0
        effect(() => { effect(() => { inner(); innerRuns++ }) })
        unrelated(1)
        inner(1)
        expect(innerRuns).toBe(2)
    })

    it('leaves the effects made in a microEffect to the surrounding owner', () => {
        const n = signal(0)
        let innerRuns = 0
        const stop = effect(() => {
            microEffect(() => {
                n()
                effect(() => { n(); innerRuns++ })
            })
        })
        expect(innerRuns).toBe(1)
        // The microEffect re-runs but owns nothing: the effect its last run made stays (it runs
        // again), and the new one is made (its first run).
        n(1)
        expect(innerRuns).toBe(3)
        stop()
    })

    it('runs every cleanup when one throws, rethrows the error, and keeps the effect alive', () => {
        const n = signal(0)
        const log = []
        let throwOnce = true
        effect(() => {
            const v = n()
            log.push(`run ${v}`)
            onCleanup(() => {
                if (throwOnce) { throwOnce = false; throw new Error('cleanup failed') }
            })
            onCleanup(() => log.push(`cleanup ${v}`))
        })
        expect(() => n(1)).toThrow('cleanup failed')
        // The other callback ran; the run for 1 did not happen.
        expect(log).toEqual(['run 0', 'cleanup 0'])
        // Still subscribed, and the callbacks that ran are not run a second time.
        n(2)
        expect(log).toEqual(['run 0', 'cleanup 0', 'run 2'])
    })

    it('runs batched writes made in a cleanup after the cleanup', () => {
        const n = signal(0)
        const seen = signal(0)
        const log = []
        effect(() => log.push(`seen ${seen()}`))
        effect(() => {
            const v = n()
            onCleanup(() => { seen(v + 10); seen(v + 20) })
        })
        n(1)
        expect(log).toEqual(['seen 0', 'seen 20'])
    })

    it('lets a nested effect stopped on its own go, while its owner lives on', async () => {
        expect(typeof gc).toBe('function')
        const tick = signal(0)
        const refs = []
        let stops = []
        const stopOuter = effect(() => {
            untrack(() => {
                for (let i = 0; i < 20; i++) {
                    const data = { i }
                    refs.push(new WeakRef(data))
                    stops.push(effect(() => { tick(); data.i }))
                }
            })
        })
        stops.forEach(stop => stop())
        stops = null
        await collect()
        expect(refs.filter(r => r.deref() !== undefined).length).toBe(0)
        stopOuter()
    })
})

describe('watch() callbacks', () => {
    it('keeps what a callback created until the next call, not until the next source change', () => {
        const source = signal({ v: 1 })
        const inner = signal(0)
        let innerRuns = 0
        const log = []
        const stop = watch(() => source().v, (v) => {
            effect(() => { inner(); innerRuns++ })
            onCleanup(() => log.push(`cleanup ${v}`))
        })
        source({ v: 2 })                // callback called: one inner effect
        source({ v: 2 })                // the watcher re-runs, the value is equal: no call
        innerRuns = 0
        inner(1)
        expect(innerRuns).toBe(1)
        expect(log).toEqual([])
        source({ v: 3 })                // the next call releases the last one's
        expect(log).toEqual(['cleanup 2'])
        innerRuns = 0
        inner(2)
        expect(innerRuns).toBe(1)
        stop()
        expect(log).toEqual(['cleanup 2', 'cleanup 3'])
        inner(3)
        expect(innerRuns).toBe(1)
    })

    it('still runs the callback\'s own onCleanup argument before the next call', () => {
        const source = signal(1)
        const log = []
        const stop = watch(source, (v, _old, cleanup) => { cleanup(() => log.push(`arg ${v}`)) }, { immediate: true })
        source(2)
        expect(log).toEqual(['arg 1'])
        stop()
        expect(log).toEqual(['arg 1', 'arg 2'])
    })
})

describe('string templates under re-running effects', () => {
    function mount(template, context) {
        const container = document.createElement('div')
        document.body.appendChild(container)
        const { effects } = mountTemplate(template, container, context, {})
        return { container, effects }
    }

    it('keeps the bindings of rows kept across a list change', () => {
        const rows = signal([{ id: 1, label: signal('a') }, { id: 2, label: signal('b') }])
        const { container } = mount('<ul><li f-for="row in rows" :key="row.id">{{ row.label() }}</li></ul>', { rows })
        const first = rows()[0]
        rows([...rows(), { id: 3, label: signal('c') }])
        first.label('A')
        expect(container.textContent).toBe('Abc')
    })

    it('keeps the bindings of an f-if branch inside a row across list changes', () => {
        const show = signal(true)
        const rows = signal([{ id: 1, label: signal('a') }])
        const { container } = mount('<ul><li f-for="row in rows" :key="row.id"><b f-if="show()">{{ row.label() }}</b></li></ul>', { rows, show })
        const first = rows()[0]
        rows([...rows(), { id: 2, label: signal('b') }])
        first.label('A')
        expect(container.textContent).toBe('Ab')
        show(false)
        expect(container.textContent).toBe('')
        show(true)
        first.label('AA')
        expect(container.textContent).toBe('AAb')
    })

    it('keeps the bindings of an f-if branch when the condition re-runs to the same branch', () => {
        const n = signal(1)
        const label = signal('x')
        const { container } = mount('<div><p f-if="n() > 0">{{ label() }}</p></div>', { n, label })
        n(2)
        label('y')
        expect(container.textContent).toBe('y')
    })

    it('lets the rows of a cleared list go', async () => {
        expect(typeof gc).toBe('function')
        const rows = signal([])
        const { container } = mount('<ul><li f-for="row in rows" :key="row.id" :title="row.id">{{ row.label() }}</li></ul>', { rows })
        let list = Array.from({ length: 50 }, (_, i) => ({ id: i, label: signal(`row ${i}`) }))
        const refs = list.map(r => new WeakRef(r))
        rows(list)
        expect(container.querySelectorAll('li').length).toBe(50)
        list = null
        rows([])
        await collect()
        expect(refs.filter(r => r.deref() !== undefined).length).toBe(0)
    })
})
