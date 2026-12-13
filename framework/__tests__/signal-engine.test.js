import { describe, it, expect, vi, afterEach } from 'vitest'
import * as engine from '../core/signal.js'
import * as legacy from './fixtures/signal-legacy.js'

// Issue 1 step 2: the link-based reactive engine.
// 1. Differential test: random graphs run on the new engine and on a frozen copy of the
//    old one; both must end in the same state, and the new one must also be glitch-free.
// 2. Targeted tests for the guarantees the new engine adds or keeps.

const { signal, computed, effect, microEffect, batch, untrack, onCleanup } = engine

afterEach(() => vi.restoreAllMocks())

/** Small deterministic PRNG (mulberry32) so failures name a reproducible seed. */
function rng(seed) {
    let a = seed >>> 0
    return () => {
        a = (a + 0x6D2B79F5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

/** Builds a random graph spec: signals, computeds over earlier nodes, effects, and update steps. */
function makeSpec(seed) {
    const r = rng(seed)
    const int = (n) => Math.floor(r() * n)
    const pick = (n, k) => Array.from({ length: k }, () => int(n))

    const signalCount = 2 + int(4)
    const initial = Array.from({ length: signalCount }, () => int(10))
    const computeds = []
    const computedCount = 2 + int(7)
    for (let i = 0; i < computedCount; i++) {
        const available = signalCount + i
        const kind = ['sum', 'pick', 'bucket'][int(3)]
        const refs = kind === 'sum' ? pick(available, 1 + int(3)) : kind === 'pick' ? pick(available, 3) : pick(available, 1)
        computeds.push({ kind, refs })
    }
    const nodeCount = signalCount + computedCount
    const effects = Array.from({ length: 2 + int(4) }, () => {
        const kind = r() < 0.3 ? 'pick' : 'sum'
        return { kind, refs: kind === 'pick' ? pick(nodeCount, 3) : pick(nodeCount, 1 + int(3)) }
    })
    const steps = Array.from({ length: 25 }, () => {
        const roll = r()
        if (roll < 0.08) return { type: 'dispose', effect: int(effects.length) }
        const writes = Array.from({ length: roll < 0.5 ? 1 : 2 + int(3) }, () => [int(signalCount), int(10)])
        return { type: roll < 0.5 ? 'write' : 'batch', writes }
    })
    return { signalCount, initial, computeds, effects, steps }
}

/** Evaluates one computed/effect formula with `get` reading a node. */
function evaluate(def, get) {
    if (def.kind === 'sum') return def.refs.reduce((total, ref) => total + get(ref), 0)
    if (def.kind === 'bucket') return Math.floor(get(def.refs[0]) / 4)
    const [cond, a, b] = def.refs
    return get(cond) % 2 === 0 ? get(a) : get(b)
}

/** Expected values computed from scratch for the given signal values. */
function oracle(spec, values) {
    const cache = new Map()
    const get = (ref) => {
        if (ref < spec.signalCount) return values[ref]
        if (!cache.has(ref)) cache.set(ref, evaluate(spec.computeds[ref - spec.signalCount], get))
        return cache.get(ref)
    }
    return {
        computeds: spec.computeds.map((_, i) => get(spec.signalCount + i)),
        effects: spec.effects.map((def) => evaluate(def, get)),
    }
}

/** Runs a spec on one engine and records every effect run, per step. */
function run(api, spec) {
    const nodes = spec.initial.map((v) => api.signal(v))
    for (const def of spec.computeds) nodes.push(api.computed(() => evaluate(def, (ref) => nodes[ref]())))

    let step = -1
    const runs = []
    const last = spec.effects.map(() => undefined)
    const disposers = spec.effects.map((def, e) => api.effect(() => {
        const value = evaluate(def, (ref) => nodes[ref]())
        last[e] = value
        runs.push({ step, effect: e, value })
    }))

    const alive = spec.effects.map(() => true)
    const values = spec.initial.slice()
    const snapshots = []
    spec.steps.forEach((s, i) => {
        step = i
        if (s.type === 'dispose') {
            disposers[s.effect]()
            alive[s.effect] = false
        } else if (s.type === 'write') {
            for (const [ref, v] of s.writes) { nodes[ref](v); values[ref] = v }
        } else {
            api.batch(() => { for (const [ref, v] of s.writes) { nodes[ref](v); values[ref] = v } })
        }
        snapshots.push({
            values: values.slice(),
            alive: alive.slice(),
            last: last.slice(),
            computeds: spec.computeds.map((_, c) => nodes[spec.signalCount + c]()),
        })
    })
    disposers.forEach((d) => d())
    return { runs, snapshots }
}

describe('reactive engine: differential test against the old engine', () => {
    const SEEDS = 300

    it(`agrees with the old engine and with a from-scratch oracle on ${SEEDS} random graphs`, () => {
        // Mismatches are collected and asserted once: ~100k expect() calls would be slow.
        const failures = []
        const check = (ok, message) => { if (!ok && failures.length < 10) failures.push(message) }

        for (let seed = 1; seed <= SEEDS; seed++) {
            const spec = makeSpec(seed)
            const now = run(engine, spec)
            const old = run(legacy, spec)
            const runsByStep = spec.steps.map(() => [])
            for (const r of now.runs) if (r.step >= 0) runsByStep[r.step].push(r)

            spec.steps.forEach((_, i) => {
                const snap = now.snapshots[i]
                const expected = oracle(spec, snap.values)
                const where = `seed ${seed}, step ${i}`

                // Computed reads are correct after every step.
                check(JSON.stringify(snap.computeds) === JSON.stringify(expected.computeds),
                    `${where}: computeds ${JSON.stringify(snap.computeds)}, expected ${JSON.stringify(expected.computeds)}`)

                spec.effects.forEach((_, e) => {
                    if (!snap.alive[e]) return
                    // Every live effect ends the step with the right value, on both engines.
                    check(snap.last[e] === expected.effects[e], `${where}: effect ${e} = ${snap.last[e]}, expected ${expected.effects[e]}`)
                    check(old.snapshots[i].last[e] === snap.last[e], `${where}: effect ${e} differs from the old engine`)
                })

                // Glitch-free: each effect runs at most once per step, never on half-updated
                // state, and never after it was disposed.
                const seen = new Set()
                for (const r of runsByStep[i]) {
                    check(!seen.has(r.effect), `${where}: effect ${r.effect} ran more than once`)
                    seen.add(r.effect)
                    check(r.value === expected.effects[r.effect], `${where}: effect ${r.effect} saw a glitch (${r.value})`)
                    check(snap.alive[r.effect], `${where}: disposed effect ${r.effect} ran`)
                }
            })
        }
        expect(failures).toEqual([])
    }, 30000)
})

describe('reactive engine: update order', () => {
    it('runs a diamond-shaped effect once per write and never on half-updated state (old engine ran it twice)', () => {
        const count = (api) => {
            const a = api.signal(1)
            const doubled = api.computed(() => a() * 2)
            const plusOne = api.computed(() => a() + 1)
            const seen = []
            api.effect(() => seen.push([doubled(), plusOne()]))
            a(2)
            return seen
        }
        expect(count(engine)).toEqual([[2, 2], [4, 3]])
        expect(count(legacy).length).toBeGreaterThan(2)
    })

    it('returns fresh computed values inside a batch', () => {
        const a = signal(1)
        const doubled = computed(() => a() * 2)
        effect(() => doubled())
        let inside
        batch(() => {
            a(5)
            inside = doubled()
        })
        expect(inside).toBe(10)
    })

    it('runs effects depending on a write made inside an effect after that effect, once', () => {
        const source = signal(0)
        const derived = signal(0)
        const log = []
        effect(() => {
            const v = source()
            derived(v * 10)
            log.push(`writer ${v}`)
        })
        effect(() => log.push(`reader ${derived()}`))
        log.length = 0
        source(1)
        expect(log).toEqual(['writer 1', 'reader 10'])
    })

    it('runs subscribers in the order they subscribed', () => {
        const s = signal(0)
        const log = []
        effect(() => { s(); log.push('a') })
        effect(() => { s(); log.push('b') })
        effect(() => { s(); log.push('c') })
        log.length = 0
        s(1)
        s(2)
        expect(log).toEqual(['a', 'b', 'c', 'a', 'b', 'c'])
    })
})

describe('reactive engine: guards and errors', () => {
    it('does not warn when an effect writes a signal before reading it', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => { })
        const s = signal(0)
        let runs = 0
        effect(() => {
            s(5)
            s()
            runs++
        })
        expect(runs).toBe(1)
        expect(warn).not.toHaveBeenCalled()
    })

    it('stops two effects that keep updating each other, with a warning', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => { })
        const a = signal(0)
        const b = signal(0)
        effect(() => b(a() + 1))
        effect(() => a(b() + 1))
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Recursive effect detected'))
        // The engine is still usable afterwards.
        const c = signal(1)
        let seen
        effect(() => { seen = c() })
        c(2)
        expect(seen).toBe(2)
    })

    it('keeps running other effects when one throws, then rethrows the first error from the write', () => {
        const s = signal(0)
        let other = 0
        effect(() => { if (s() === 1) throw new Error('boom') })
        effect(() => { other = s() })
        expect(() => s(1)).toThrow('boom')
        expect(other).toBe(1)
        s(2)
        expect(other).toBe(2)
    })

    it('lets a computed error reach the reader and evaluates again on the next read', () => {
        const s = signal(0)
        let calls = 0
        const c = computed(() => {
            calls++
            if (s() === 1) throw new Error('bad')
            return s()
        })
        expect(c()).toBe(0)
        s(1)
        expect(() => c()).toThrow('bad')
        expect(() => c()).toThrow('bad')
        expect(calls).toBe(3)
        s(2)
        expect(c()).toBe(2)
    })

    it('flushes queued effects even when the batch callback throws', () => {
        const s = signal(0)
        let seen = 0
        effect(() => { seen = s() })
        expect(() => batch(() => { s(3); throw new Error('stop') })).toThrow('stop')
        expect(seen).toBe(3)
    })

    it('returns the batch callback value', () => {
        expect(batch(() => 42)).toBe(42)
    })
})

describe('reactive engine: subscriptions and disposal', () => {
    // White-box: count the links in a source's subscriber list. Leaked links don't change
    // behavior (version checks hide them) but keep dead effects reachable.
    const subscriberCount = (accessor) => {
        const key = Object.getOwnPropertySymbols(accessor).find((k) => k.description === 'fusee.node')
        let n = 0
        for (let link = accessor[key]._targets; link !== null; link = link._nextTarget) n++
        return n
    }

    it('leaves no subscriptions behind for dropped branches, disposed effects and unread computeds', () => {
        const useA = signal(true)
        const a = signal(1)
        const b = signal(2)
        const stop = effect(() => { useA() ? a() : b() })
        expect([subscriberCount(a), subscriberCount(b)]).toEqual([1, 0])
        useA(false)
        expect([subscriberCount(a), subscriberCount(b)]).toEqual([0, 1])
        stop()
        expect([subscriberCount(useA), subscriberCount(a), subscriberCount(b)]).toEqual([0, 0, 0])

        const s = signal(1)
        const doubled = computed(() => s() * 2)
        const stopReader = effect(() => doubled())
        expect(subscriberCount(s)).toBe(1)
        stopReader()
        expect(subscriberCount(s)).toBe(0)
        doubled()
        expect(subscriberCount(s)).toBe(0)
    })

    it('drops the subscription to a branch an effect stopped reading', () => {
        const useA = signal(true)
        const a = signal(1)
        const b = signal(2)
        let runs = 0
        effect(() => { runs++; useA() ? a() : b() })
        useA(false)
        runs = 0
        a(10)
        expect(runs).toBe(0)
        b(20)
        expect(runs).toBe(1)
    })

    it('stops evaluating a computed once nothing reads it', () => {
        const s = signal(1)
        let calls = 0
        const c = computed(() => { calls++; return s() * 2 })
        const stop = effect(() => c())
        expect(calls).toBe(1)
        stop()
        s(2)
        s(3)
        expect(calls).toBe(1)
        expect(c()).toBe(6)
        expect(calls).toBe(2)
    })

    it('does not re-run a computed read outside an effect when nothing changed', () => {
        const s = signal(1)
        let calls = 0
        const c = computed(() => { calls++; return s() })
        c(); c(); c()
        expect(calls).toBe(1)
        s(2)
        expect(c()).toBe(2)
        expect(calls).toBe(2)
    })

    it('does not run an effect disposed while it was queued', () => {
        const s = signal(0)
        let runs = 0
        const stop = effect(() => { s(); runs++ })
        batch(() => {
            s(1)
            stop()
        })
        expect(runs).toBe(1)
    })

    it('can dispose an effect from inside its own run', () => {
        const s = signal(0)
        let runs = 0
        let stop
        stop = effect(() => {
            runs++
            if (s() === 1) stop()
        })
        s(1)
        s(2)
        expect(runs).toBe(2)
    })

    it('re-subscribes a signal cleared with _clearSubscribers when the effect next runs', () => {
        const a = signal(0)
        const b = signal(0)
        let runs = 0
        effect(() => { a(); b(); runs++ })
        a._clearSubscribers()
        a(1)
        expect(runs).toBe(1)
        b(1)
        expect(runs).toBe(2)
        a(2)
        expect(runs).toBe(3)
    })

    it('keeps onCleanup and nested effects for dispose, as before', () => {
        const s = signal(0)
        const log = []
        const stop = effect(() => {
            s()
            onCleanup(() => log.push('cleanup'))
            effect(() => { s(); log.push('child') })
        })
        expect(log).toEqual(['child'])
        stop()
        expect(log).toContain('cleanup')
    })

    it('gives microEffect no owner: nested effects belong to the outer effect', () => {
        const s = signal(0)
        let childRuns = 0
        const stop = effect(() => {
            microEffect(() => {
                effect(() => { s(); childRuns++ })
            })
        })
        stop()
        s(1)
        expect(childRuns).toBe(1)
    })

    it('does not track reads inside untrack()', () => {
        const s = signal(0)
        let runs = 0
        effect(() => { untrack(() => s()); runs++ })
        s(1)
        expect(runs).toBe(1)
    })
})
