import { getInFlightStore } from './async-context.js'
import { _registerResourceCache, getHydratedEntries } from './hydration.js'
import { resolveSignalInitial } from './signal-scope.js'

let currentEffect = null
let currentOwner = null
let onEffectCreated = null

/** Registers the hook used by components to track effect disposers. */
export function setEffectHook(fn) { onEffectCreated = fn }

/** Registers cleanup work on the effect currently being evaluated. */
export function onCleanup(fn) {
    if (!currentOwner) return
    // Owners allocate their cleanup set on first use; most effects never register one.
    (currentOwner.cleanups ??= new Set()).add(fn)
}

let batchDepth = 0
const pendingEffects = new Set()

/** Groups signal writes so dependent effects run once after the outer batch ends. */
export function batch(fn) {
    batchDepth++
    try {
        return fn()
    } finally {
        batchDepth--
        if (batchDepth === 0) {
            while (pendingEffects.size > 0) {
                const toRun = [...pendingEffects]
                pendingEffects.clear()
                for (const eff of toRun) eff()
            }
        }
    }
}

const asyncJobQueueHigh = []
const asyncJobQueueLow = []
let asyncJobFlushScheduled = false

/** Runs queued async jobs in priority order and keeps one failed job isolated. */
function flushAsyncJobs() {
    asyncJobFlushScheduled = false

    while (asyncJobQueueHigh.length || asyncJobQueueLow.length) {
        const job = asyncJobQueueHigh.shift() || asyncJobQueueLow.shift()
        try {
            job()
        } catch (e) {
            console.warn('[framework] Async job error:', e)
        }
    }
}

/** Schedules a callback for the next async flush, with optional low priority. */
export function scheduleAsyncJob(fn, opts = {}) {
    const priority = opts.priority || 'high'
    if (priority === 'low') asyncJobQueueLow.push(fn)
    else asyncJobQueueHigh.push(fn)

    if (!asyncJobFlushScheduled) {
        asyncJobFlushScheduled = true
        setTimeout(flushAsyncJobs, 0)
    }
}

/** Runs an effect immediately or defers it until the active batch completes. */
function scheduleEffect(effectFn) {
    if (batchDepth > 0) {
        pendingEffects.add(effectFn)
    } else {
        effectFn()
    }
}

const SUBSCRIBERS = Symbol('fusee.subscribers')

/** Shared by every signal (called as a method) so each signal doesn't allocate its own closure. */
function clearSubscribers() {
    this[SUBSCRIBERS]?.clear()
}

/** Schedules every subscriber of a signal, iterating a snapshot only when re-entry could matter. */
function notifySubscribers(subscribers) {
    if (subscribers.size === 0) return
    if (subscribers.size === 1) {
        // A single subscriber may delete and re-add itself while running; take it out first.
        let only
        for (const sub of subscribers) { only = sub; break }
        scheduleEffect(only)
        return
    }
    for (const sub of [...subscribers]) scheduleEffect(sub)
}

/** Creates a readable/writable reactive accessor, including reactive array helpers. */
export function signal(initialValue) {
    let value = resolveSignalInitial(initialValue)
    const subscribers = new Set()

    function accessor() {
        if (arguments.length === 0) {
            if (currentEffect) {
                subscribers.add(currentEffect)
                currentEffect.deps.add(subscribers)
            }
            return value
        } else {
            const newValue = arguments[0]
            if (!Object.is(value, newValue)) {
                value = newValue
                notifySubscribers(subscribers)
            }
        }
    }

    accessor.isSignal = true
    accessor[SUBSCRIBERS] = subscribers
    accessor._clearSubscribers = clearSubscribers

    if (Array.isArray(initialValue)) {
        addMutatingArrayMethods(accessor)
        addReactiveArrayMethods(accessor)
    }

    return accessor
}

/** Creates an immediately-running tracked computation and returns its disposer. */
export function effect(fn) {
    let active = true
    let running = false

    // children/cleanups are created on first use: leaf effects never nest or register cleanups.
    const owner = {
        children: null,
        cleanups: null
    }

    const run = () => {
        if (!active || running) {
            if (running) console.warn('[framework] Recursive effect detected')
            return
        }

        running = true

        for (const dep of run.deps) dep.delete(run)
        run.deps.clear()

        const prevEffect = currentEffect
        const prevOwner = currentOwner

        currentEffect = run
        currentOwner = owner

        try { fn() }
        finally {
            currentEffect = prevEffect
            currentOwner = prevOwner
            running = false
        }
    }

    run.deps = new Set()

    const cleanup = () => {
        if (!active) return
        active = false

        pendingEffects.delete(run)

        for (const dep of run.deps) dep.delete(run)
        run.deps.clear()

        if (owner.children) {
            for (const child of owner.children) child()
            owner.children.clear()
        }

        if (owner.cleanups) {
            for (const fn of owner.cleanups) fn()
            owner.cleanups.clear()
        }
    }

    if (onEffectCreated) onEffectCreated(cleanup)
    if (currentOwner) {
        (currentOwner.children ??= new Set()).add(cleanup)
    }

    run()
    return cleanup
}

/**
 * Creates a tracked computation without component ownership or nested cleanup.
 * Used for leaf DOM bindings (text, attributes, class): no owner, one deps set.
 */
export function microEffect(fn) {
    let active = true
    let running = false

    const run = () => {
        if (!active || running) {
            if (running) console.warn('[framework] Recursive effect detected')
            return
        }
        running = true
        for (const dep of run.deps) dep.delete(run)
        run.deps.clear()
        const prev = currentEffect
        currentEffect = run
        try { fn() }
        finally {
            currentEffect = prev
            running = false
        }
    }

    run.deps = new Set()

    const cleanup = () => {
        if (!active) return
        active = false
        pendingEffects.delete(run)
        for (const dep of run.deps) dep.delete(run)
        run.deps.clear()
    }

    if (onEffectCreated) onEffectCreated(cleanup)

    run()
    return cleanup
}

/** Creates a lazily recomputed, read-only signal derived from other signals. */
export function computed(fn) {
    let value
    let dirty = true
    let active = true
    const subscribers = new Set()
    const deps = new Set()

    const computedNode = () => {
    if (!active || dirty) return

    if (subscribers.size > 0) {
        if (!runRecompute()) return
    } else {
        dirty = true
        for (const d of deps) d.delete(computedNode)
        deps.clear()
        return
    }

    for (const sub of [...subscribers]) scheduleEffect(sub)
}

    computedNode.deps = deps

    let computing = false

    function runRecompute() {
        if (computing) {
            console.warn('[framework] Circular dependency detected in computed()')
            return false
        }

        computing = true
        for (const d of deps) d.delete(computedNode)
        deps.clear()

        const prevEffect = currentEffect
        currentEffect = active ? computedNode : null
        try {
            const newValue = fn()
            const changed = !Object.is(newValue, value)
            value = newValue
            dirty = false
            return changed
        } finally {
            currentEffect = prevEffect
            computing = false
        }
    }

    function accessor() {
        if (arguments.length === 0) {
            if (active && currentEffect) {
                subscribers.add(currentEffect)
                currentEffect.deps.add(subscribers)
            }

            if (dirty) {
                runRecompute()
            }

            return value
        }
        console.warn('[framework] computed() is read-only')
    }

    accessor.dispose = () => {
        active = false
        dirty = true
        pendingEffects.delete(computedNode)
        for (const d of deps) d.delete(computedNode)
        deps.clear()
        subscribers.clear()
    }

    accessor.isSignal = true
    accessor.readonly = true
    addReactiveArrayMethods(accessor)

    return accessor
}

/** Evaluates a callback without recording signal reads as dependencies. */
export function untrack(fn) {
    const prevEffect = currentEffect
    currentEffect = null
    try {
        return fn()
    } finally {
        currentEffect = prevEffect
    }
}

/**
 * Runs a callback outside any tracking effect and owner, so signal reads are not tracked
 * and effects it creates are not disposed when the surrounding effect re-runs.
 */
export function runDetached(fn) {
    const prevEffect = currentEffect
    const prevOwner = currentOwner
    currentEffect = null
    currentOwner = null
    try {
        return fn()
    } finally {
        currentEffect = prevEffect
        currentOwner = prevOwner
    }
}

/** Watches one or more signal sources and invokes a callback when their values change. */
export function watch(source, callback, options = {}) {
    if (typeof callback !== 'function') {
        console.warn('[framework] watch() callback must be a function')
        return () => { }
    }

    const { immediate = false, equals = Object.is } = options
    const { getter, isMultiSource } = normalizeWatchSource(source)

    let initialized = false
    let oldValue
    const cleanupRef = { fn: null }

    const onCleanup = (fn) => {
        if (typeof fn !== 'function') {
            console.warn('[framework] onCleanup() expects a function')
            return
        }
        cleanupRef.fn = fn
    }

    const stopEffect = effect(() => {
        const newValue = getter()

        if (!initialized) {
            initialized = true
            oldValue = cloneWatchValue(newValue, isMultiSource)
            if (immediate) {
                untrack(() => callback(newValue, undefined, onCleanup))
            }
            return
        }

        if (!hasWatchChanged(newValue, oldValue, isMultiSource, equals)) {
            return
        }

        const previousValue = oldValue
        oldValue = cloneWatchValue(newValue, isMultiSource)

        runWatchCleanup(cleanupRef)
        untrack(() => callback(newValue, previousValue, onCleanup))
    })

    return () => {
        stopEffect()
        runWatchCleanup(cleanupRef)
    }
}

/** Logs reactive values in development and returns the effect disposer. */
export function inspect(...args) {
    const isDev = typeof import.meta.env !== 'undefined' ? !!import.meta.env.DEV : true
    if (!isDev) return

    return effect(() => {
        const values = args.map(arg => {
            if (typeof arg === 'function') {
                return arg()
            }
            return arg
        })
        console.log('[inspect]', ...values)
    })
}

const REACTIVE_ARRAY_METHODS = {
    map: (acc) => (fn) => computed(() => acc()?.map?.(fn) ?? []),
    filter: (acc) => (fn) => computed(() => acc()?.filter?.(fn) ?? []),
    slice: (acc) => (...args) => computed(() => acc()?.slice?.(...args) ?? []),
    concat: (acc) => (...args) => computed(() => acc()?.concat?.(...args) ?? []),
    flat: (acc) => (depth) => computed(() => acc()?.flat?.(depth) ?? []),
    flatMap: (acc) => (fn) => computed(() => acc()?.flatMap?.(fn) ?? []),
    find: (acc) => (fn) => computed(() => acc()?.find?.(fn)),
    findLast: (acc) => (fn) => computed(() => acc()?.findLast?.(fn)),
    findIndex: (acc) => (fn) => computed(() => acc()?.findIndex?.(fn)),
    findLastIndex: (acc) => (fn) => computed(() => acc()?.findLastIndex?.(fn)),
    indexOf: (acc) => (searchElement, fromIdx) => computed(() => acc()?.indexOf?.(searchElement, fromIdx)),
    lastIndexOf: (acc) => (searchElement, fromIdx) => computed(() => acc()?.lastIndexOf?.(searchElement, fromIdx)),
    includes: (acc) => (searchElement, fromIdx) => computed(() => acc()?.includes?.(searchElement, fromIdx)),
    every: (acc) => (fn) => computed(() => acc()?.every?.(fn)),
    some: (acc) => (fn) => computed(() => acc()?.some?.(fn)),
    reduce: (acc) => (...args) => computed(() => acc()?.reduce?.(...args)),
    at: (acc) => (index) => computed(() => acc()?.at?.(index)),
    join: (acc) => (separator) => computed(() => acc()?.join?.(separator) ?? ''),
}

function addReactiveArrayMethods(accessor) {
    for (const name in REACTIVE_ARRAY_METHODS) {
        Object.defineProperty(accessor, name, {
            get() {
                const method = REACTIVE_ARRAY_METHODS[name](accessor)
                Object.defineProperty(accessor, name, { value: method, writable: true, configurable: true })
                return method
            },
            configurable: true,
            enumerable: false,
        })
    }
}

/** Adds immutable-style array mutations that publish a new array value. */
function addMutatingArrayMethods(accessor) {
    accessor.push = (...items) => {
        const next = [...accessor(), ...items]
        accessor(next)
        return next.length
    }

    accessor.pop = () => {
        const arr = accessor()
        if (arr.length === 0) return undefined
        const item = arr[arr.length - 1]
        accessor(arr.slice(0, -1))
        return item
    }

    accessor.shift = () => {
        const arr = accessor()
        if (arr.length === 0) return undefined
        const item = arr[0]
        accessor(arr.slice(1))
        return item
    }

    accessor.unshift = (...items) => {
        const next = [...items, ...accessor()]
        accessor(next)
        return next.length
    }

    accessor.splice = (start, deleteCount, ...items) => {
        const arr = [...accessor()]
        const removed = arr.splice(start, deleteCount, ...items)
        accessor(arr)
        return removed
    }

    accessor.remove = (predicate) => {
        accessor(accessor().filter((item, i) => !predicate(item, i)))
    }

    accessor.clear = () => {
        accessor([])
    }

    accessor.sort = (compareFn) => {
        const next = [...accessor()].sort(compareFn)
        accessor(next)
        return accessor
    }

    accessor.reverse = () => {
        const next = [...accessor()].reverse()
        accessor(next)
        return accessor
    }
}

/** Normalizes a single or multi-source watch declaration into getter functions. */
function normalizeWatchSource(source) {
    if (Array.isArray(source)) {
        const getters = source.map(normalizeSingleWatchSource)
        return {
            getter: () => getters.map(get => get()),
            isMultiSource: true
        }
    }
    return {
        getter: normalizeSingleWatchSource(source),
        isMultiSource: false
    }
}

/** Normalizes one watch source and warns when the source is not callable. */
function normalizeSingleWatchSource(source) {
    if (typeof source === 'function') return source
    console.warn('[framework] watch() source should be a signal, getter, or an array of those')
    return () => source
}

/** Copies multi-source snapshots so later mutations do not rewrite old values. */
function cloneWatchValue(value, isMultiSource) {
    if (isMultiSource && Array.isArray(value)) return value.slice()
    return value
}

/** Applies the configured equality rule to single- and multi-source watches. */
function hasWatchChanged(newValue, oldValue, isMultiSource, equals) {
    if (isMultiSource) {
        if (!Array.isArray(oldValue) || newValue.length !== oldValue.length) return true
        for (let i = 0; i < newValue.length; i++) {
            if (!equals(newValue[i], oldValue[i])) return true
        }
        return false
    }
    return !equals(newValue, oldValue)
}

/** Creates an async resource accessor with caching, deduplication, and refetching. */
export function resource(sourceOrFetcher, fetcherOrOptions, optionsObj) {
    let source = null
    let actualFetcher = null
    let options = {}

    if (arguments.length === 1) {
        actualFetcher = sourceOrFetcher
    } else if (arguments.length === 2) {
        if (typeof fetcherOrOptions === 'function') {
            source = sourceOrFetcher
            actualFetcher = fetcherOrOptions
        } else {
            actualFetcher = sourceOrFetcher
            options = fetcherOrOptions || {}
        }
    } else if (arguments.length >= 3) {
        source = sourceOrFetcher
        actualFetcher = fetcherOrOptions
        options = optionsObj || {}
    }

    const data = signal(undefined)
    const loading = signal(false)
    const isFetching = signal(false)
    const error = signal(undefined)

    let currentPromiseId = 0
    let currentPromise = null
    const staleTime = typeof options.staleTime === 'number' ? options.staleTime : 0

    const resourceKey = options.key !== undefined ? String(options.key) : (actualFetcher.name || 'anonymous')
    const hydratedEntries = getHydratedEntries(resourceKey)
    const cache = hydratedEntries ? new Map(hydratedEntries) : new Map()
    _registerResourceCache(resourceKey, cache)

    /** Converts resource inputs into stable cache keys. */
    function serializeKey(input) {
        if (input === undefined) return 'undefined'
        if (input === null) return 'null'
        if (typeof input === 'object') return JSON.stringify(input)
        return String(input)
    }

    /** Invokes a fetcher while converting synchronous throws into rejections. */
    function makeScheduledPromise(runFetcher) {
        try {
            return Promise.resolve(runFetcher())
        } catch (e) {
            return Promise.reject(e)
        }
    }

    /** Loads a resource value, reusing fresh cache entries and in-flight work. */
    async function load(input, force = false) {
        const key = serializeKey(input)
        const cached = force ? null : cache.get(key)
        const isStale = !cached || (Date.now() - cached.updatedAt > staleTime)

        if (cached) {
            batch(() => {
                data(cached.data)
                error(undefined)
                loading(false)
            })
            if (!isStale && !force) return
            batch(() => { isFetching(true) })
        } else {
            batch(() => {
                loading(true)
                isFetching(true)
                error(undefined)
            })
        }

        const id = ++currentPromiseId

        batch(() => {
            isFetching(true)
        })

        let promise

        const { byKey, byFetcher } = getInFlightStore()

        if (options.key !== undefined) {
            const dedupeKey = `key_${options.key}_${key}`
            promise = byKey.get(dedupeKey)
            if (!promise) {
                promise = makeScheduledPromise(() => actualFetcher(input))
                byKey.set(dedupeKey, promise)
                promise.finally(() => {
                    if (byKey.get(dedupeKey) === promise) {
                        byKey.delete(dedupeKey)
                    }
                }).catch(() => {})
            }
        } else {
            let inFlightMap = byFetcher.get(actualFetcher)
            if (!inFlightMap) {
                inFlightMap = new Map()
                byFetcher.set(actualFetcher, inFlightMap)
            }
            promise = inFlightMap.get(key)
            if (!promise) {
                promise = makeScheduledPromise(() => actualFetcher(input))
                inFlightMap.set(key, promise)
                promise.finally(() => {
                    if (inFlightMap.get(key) === promise) {
                        inFlightMap.delete(key)
                    }
                }).catch(() => {})
            }
        }

        currentPromise = promise

        try {
            const result = await promise

            if (id !== currentPromiseId) return

            cache.set(key, { data: result, updatedAt: Date.now() })

            batch(() => {
                data(result)
                loading(false)
                isFetching(false)
            })

            currentPromise = null
        } catch (err) {
            if (id !== currentPromiseId) return

            batch(() => {
                error(err)
                loading(false)
                isFetching(false)
            })

            currentPromise = null
        }
    }

    if (source) {
        effect(() => {
            const input = typeof source === 'function' ? source() : source
            if (input !== null && input !== false && input !== undefined) {
                load(input)
            }
        })
    } else {
        load()
    }

    const accessor = () => data()
    accessor.isSignal = true
    accessor.loading = loading
    accessor.isFetching = isFetching
    accessor.error = error
    accessor.read = () => {
        if (loading() && currentPromise) {
            throw currentPromise
        }
        const err = error()
        if (err !== undefined) {
            throw err
        }
        return data()
    }

    const mutate = (val) => {
        const input = source ? (typeof source === 'function' ? source() : source) : undefined
        const key = serializeKey(input)
        cache.set(key, { data: val, updatedAt: Date.now() })
        data(val)
    }

    const refetch = () => {
        const input = source ? (typeof source === 'function' ? source() : source) : undefined
        load(input, true)
    }

    return [accessor, { mutate, refetch }]
}

/** Runs and clears the cleanup registered by the previous watch callback. */
function runWatchCleanup(cleanupRef) {
    if (typeof cleanupRef.fn === 'function') {
        const fn = cleanupRef.fn
        cleanupRef.fn = null
        untrack(() => fn())
    }
}

/** Resolves promise-throwing renders into a signal with pending and error state. */
export function createSuspense(renderFn, fallbackFn, options = {}) {
    const out = signal(undefined)
    const pending = signal(false)
    const errSig = signal(undefined)

    const retryTick = signal(0)
    let token = 0

    const dispose = effect(() => {
        retryTick()
        const myToken = ++token
        let canceled = false
        onCleanup(() => { canceled = true })

        try {
            pending(false)
            errSig(undefined)
            const v = renderFn()
            out(v)
        } catch (e) {
            if (e instanceof Promise) {
                pending(true)
                errSig(undefined)
                out(typeof fallbackFn === 'function' ? fallbackFn() : fallbackFn)

                e.then(
                    () => {
                        if (canceled) return
                        if (myToken !== token) return
                        retryTick(retryTick() + 1)
                    },
                    (err) => {
                        if (canceled) return
                        if (myToken !== token) return
                        errSig(err)
                        pending(false)
                        if (options.onError) options.onError(err)
                        retryTick(retryTick() + 1)
                    }
                )

                return
            }

            errSig(e)
            pending(false)
            if (options.onError) options.onError(e)
        }
    })

    out.pending = pending
    out.error = errSig

    return [out, dispose]
}