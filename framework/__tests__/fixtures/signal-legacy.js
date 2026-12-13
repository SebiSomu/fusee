// Frozen copy of the reactive core as it was before the link-based engine (Issue 1 step 2).
// Only the differential test imports it, to compare both engines on random graphs.
// Array helpers and SSR scope lookup are left out; do not use this file anywhere else.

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
    let value = initialValue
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
