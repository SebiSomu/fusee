import { getInFlightStore } from './async-context.js'
import { _registerResourceCache, getHydratedEntries } from './hydration.js'
import { resolveSignalInitial } from './signal-scope.js'

// --- Reactive core ---------------------------------------------------------------

const NOTIFIED = 1             // effect: queued; computed: change already pushed to its targets
const OUTDATED = 2             // computed: a source may have changed since the last evaluation
const RUNNING = 4              // evaluating now (recursion and cycle guard)
const DISPOSED = 8
const TRACKING = 16            // subscribed to its sources (effects always, computeds while they have targets)
const HAS_ERROR = 32           // computed: last evaluation threw, so the next read evaluates again
const OWNER = 64               // effect: owns nested effects and onCleanup callbacks (microEffect does not)
const SELF_WRITE = 128         // effect: a source it already read changed during its own run
const MAX_FLUSH_PASSES = 100   // An update loop that has not settled after this many flush passes is treated as recursion.

let evalContext = null    // computed or effect recording signal reads
let currentOwner = null   // effect collecting nested effects and onCleanup callbacks
let onEffectCreated = null
let batchDepth = 0
let globalVersion = 0
let queueHead = null
let queueTail = null

/** One dependency edge between a source (signal or computed) and a target (computed or effect). */
class Link {
    constructor(source, target) {
        this._source = source
        this._target = target
        this._version = 0
        this._prevSource = null
        this._nextSource = null
        this._prevTarget = null
        this._nextTarget = null
        this._rollback = null
    }
}

/** Records a read of `source` by the evaluating target, reusing the link from its last run. */
function addDependency(source) {
    const target = evalContext
    if (target === null) return null
    let link = source._node
    if (link === null || link._target !== target) {
        link = new Link(source, target)
        link._rollback = source._node
        link._prevSource = target._sources
        if (target._sources !== null) target._sources._nextSource = link
        target._sources = link
        source._node = link
        if (target._flags & TRACKING) source._subscribe(link)
        return link
    }
    if (link._version === -1) {
        link._version = 0
        if (link._nextSource !== null) {
            link._nextSource._prevSource = link._prevSource
            if (link._prevSource !== null) link._prevSource._nextSource = link._nextSource
            link._prevSource = target._sources
            link._nextSource = null
            target._sources._nextSource = link
            target._sources = link
        }
        return link
    }
    return null
}

/** Marks every source link of `target` as unread before it re-evaluates; leaves `_sources` at the tail. */
function prepareSources(target) {
    for (let link = target._sources; link !== null; link = link._nextSource) {
        const rollback = link._source._node
        if (rollback !== null) link._rollback = rollback
        link._source._node = link
        link._version = -1
        if (link._nextSource === null) {
            target._sources = link
            break
        }
    }
}

/** Drops the links the last evaluation did not read and points `_sources` back at the head. */
function cleanupSources(target) {
    let link = target._sources
    let head = null
    while (link !== null) {
        const prev = link._prevSource
        if (link._version === -1) {
            link._source._unsubscribe(link)
            if (prev !== null) prev._nextSource = link._nextSource
            if (link._nextSource !== null) link._nextSource._prevSource = prev
        } else {
            head = link
        }
        link._source._node = link._rollback
        link._rollback = null
        link = prev
    }
    target._sources = head
}

/**
 * cleanupSources() for a target that had no sources when it started evaluating (an effect's
 * first run, mostly): every link it holds was made by this evaluation and read, so none is
 * dropped. It only puts each source's `_node` back and points `_sources` at the head.
 */
function settleNewSources(target) {
    let link = target._sources
    let head = null
    while (link !== null) {
        head = link
        link._source._node = link._rollback
        link._rollback = null
        link = link._prevSource
    }
    target._sources = head
}

/** Removes every source link of a target that is not evaluating. */
function unlinkSources(target) {
    for (let link = target._sources; link !== null; link = link._nextSource) {
        link._source._unsubscribe(link)
    }
    target._sources = null
}

/** Removes every target link of a source from both lists; targets re-subscribe when they next read it. */
function detachTargets(source) {
    let link = source._targets
    source._targets = null
    source._targetsTail = null
    while (link !== null) {
        const next = link._nextTarget
        const target = link._target
        const prev = link._prevSource
        const nextSource = link._nextSource
        link._prevTarget = null
        link._nextTarget = null
        if (prev !== null) prev._nextSource = nextSource
        if (nextSource !== null) nextSource._prevSource = prev
        if (target._sources === link) target._sources = (target._flags & RUNNING) ? prev : nextSource
        if (source._node === link) source._node = link._rollback
        link = next
    }
}

/** True when a source of `target` changed since `target` last read it. Pulls stale computeds. */
function needsToRecompute(target) {
    for (let link = target._sources; link !== null; link = link._nextSource) {
        const source = link._source
        if (source._version !== link._version || !source._refresh() || source._version !== link._version) {
            return true
        }
    }
    return false
}

/** State behind a signal() accessor. */
class SignalNode {
    constructor(value) {
        this._value = value
        this._version = 0
        this._node = null
        this._targets = null
        this._targetsTail = null
    }

    _refresh() { return true }

    _subscribe(link) {
        if (link._prevTarget !== null || this._targets === link) return
        link._nextTarget = null
        link._prevTarget = this._targetsTail
        if (this._targetsTail !== null) this._targetsTail._nextTarget = link
        else this._targets = link
        this._targetsTail = link
    }

    _unsubscribe(link) {
        const prev = link._prevTarget
        const next = link._nextTarget
        if (prev === null && this._targets !== link) return
        if (prev !== null) prev._nextTarget = next
        else this._targets = next
        if (next !== null) next._prevTarget = prev
        else this._targetsTail = prev
        link._prevTarget = null
        link._nextTarget = null
    }

    _read() {
        const link = addDependency(this)
        if (link !== null) link._version = this._version
        return this._value
    }

    _write(value) {
        if (Object.is(this._value, value)) return
        this._value = value
        this._version++
        globalVersion++
        if (this._targets === null) return
        batchDepth++
        try {
            for (let link = this._targets; link !== null; link = link._nextTarget) {
                link._target._notify(link)
            }
        } finally {
            endBatch()
        }
    }
}

/** State behind a computed() accessor: lazy, cached, re-evaluated only when a source changed. */
class ComputedNode extends SignalNode {
    constructor(fn) {
        super(undefined)
        this._fn = fn
        this._sources = null
        this._globalVersion = globalVersion - 1
        this._flags = OUTDATED
    }

    _subscribe(link) {
        if (this._targets === null) {
            this._flags |= OUTDATED | TRACKING
            for (let l = this._sources; l !== null; l = l._nextSource) l._source._subscribe(l)
        }
        super._subscribe(link)
    }

    _unsubscribe(link) {
        if (this._targets === null) return
        super._unsubscribe(link)
        if (this._targets === null) {
            this._flags &= ~TRACKING
            for (let l = this._sources; l !== null; l = l._nextSource) l._source._unsubscribe(l)
        }
    }

    _notify() {
        if (this._flags & NOTIFIED) return
        this._flags |= OUTDATED | NOTIFIED
        for (let link = this._targets; link !== null; link = link._nextTarget) {
            link._target._notify(link)
        }
    }

    /** Brings the cached value up to date. Returns false only when called during its own evaluation. */
    _refresh() {
        this._flags &= ~NOTIFIED
        if (this._flags & RUNNING) return false
        if ((this._flags & (OUTDATED | TRACKING)) === TRACKING) return true
        this._flags &= ~OUTDATED
        if (this._globalVersion === globalVersion) return true
        this._globalVersion = globalVersion

        this._flags |= RUNNING
        const prevContext = evalContext
        let prepared = false
        let ok = false
        try {
            if (this._version > 0 && !(this._flags & HAS_ERROR) && !needsToRecompute(this)) {
                ok = true
                return true
            }
            prepareSources(this)
            prepared = true
            evalContext = this
            const value = this._fn()
            if (this._version === 0 || !Object.is(this._value, value)) {
                this._value = value
                this._version++
            }
            this._flags &= ~HAS_ERROR
            ok = true
        } finally {
            evalContext = prevContext
            if (prepared) cleanupSources(this)
            this._flags &= ~RUNNING
            if (!ok) {
                this._flags |= OUTDATED | HAS_ERROR
                this._globalVersion = globalVersion - 1
            }
        }
        return true
    }

    _get() {
        if (this._flags & RUNNING) {
            console.warn('[framework] Circular dependency detected in computed()')
            return this._value
        }
        if (this._flags & DISPOSED) {
            if (this._flags & OUTDATED) {
                this._flags &= ~OUTDATED
                this._value = untrack(this._fn)
            }
            return this._value
        }
        const link = addDependency(this)
        this._refresh()
        if (link !== null) link._version = this._version
        return this._value
    }

    _dispose() {
        if (this._flags & DISPOSED) return
        this._flags = (this._flags | DISPOSED | OUTDATED) & ~(TRACKING | NOTIFIED)
        detachTargets(this)
        unlinkSources(this)
    }
}

/** State behind effect() and microEffect(). */
class EffectNode {
    constructor(fn, flags) {
        this._fn = fn
        this._sources = null
        this._flags = flags | TRACKING
        this._nextQueued = null
        this._children = null
        this._cleanups = null
    }

    _notify() {
        if (this._flags & RUNNING) {
            this._flags |= SELF_WRITE
            return
        }
        if (this._flags & (NOTIFIED | DISPOSED)) return
        this._flags |= NOTIFIED
        if (queueTail === null) queueHead = this
        else queueTail._nextQueued = this
        queueTail = this
    }

    _run() {
        const prevContext = evalContext
        const prevOwner = currentOwner
        // No sources yet (a first run): nothing to mark as unread, and nothing to drop after.
        const fresh = this._sources === null
        let prepared = false
        this._flags = (this._flags | RUNNING) & ~SELF_WRITE
        batchDepth++
        try {
            // What the last run created goes before this one: its nested effects are disposed
            // and its onCleanup callbacks run, untracked and outside any owner. Only effects
            // own (see OWNER), and most have nothing here, so this is two null checks.
            if (this._children !== null || this._cleanups !== null) {
                evalContext = null
                currentOwner = null
                disposeOwned(this)
            }
            if (!fresh) {
                prepareSources(this)
                prepared = true
            }
            evalContext = this
            if (this._flags & OWNER) currentOwner = this
            this._fn()
        } finally {
            evalContext = prevContext
            currentOwner = prevOwner
            // A cleanup that threw left the sources untouched: the effect keeps them.
            if (fresh) settleNewSources(this)
            else if (prepared) cleanupSources(this)
            this._flags &= ~RUNNING
            if (this._flags & DISPOSED) {
                unlinkSources(this)
            } else if (this._flags & SELF_WRITE) {
                this._flags &= ~SELF_WRITE
                let changed = false
                try { changed = needsToRecompute(this) } catch { changed = true }
                if (changed) console.warn('[framework] Recursive effect detected')
            }
            endBatch()
        }
    }

    _dispose() {
        if (this._flags & DISPOSED) return
        this._flags |= DISPOSED
        if (!(this._flags & RUNNING)) unlinkSources(this)
        disposeOwned(this)
    }
}

/**
 * Framework internal (h.js): a leaf DOM binding (text, attribute, class, f-show, f-html).
 * A microEffect() keeps its state in closures: the binding's function closes over its
 * target, getter and last value, and the list that owns it holds `() => node._dispose()`,
 * a second closure. Here the state lives on the node instead: `_fn` is one function shared
 * by every binding of its kind, called as a method of the node (`this` is the binding), and
 * the node itself is the handle an effects list holds (see disposeEffect()).
 */
class BindingNode extends EffectNode {
    constructor(run, dom, get, arg) {
        super(run, 0)
        this._dom = dom
        this._get = get
        this._arg = arg
    }
}

/**
 * Disposes the effects created under an owner, then runs its onCleanup callbacks. Both sets
 * are taken off the owner first, so a callback that throws cannot leave entries to be run a
 * second time; every entry still runs, and the first error is rethrown at the end.
 */
function disposeOwned(owner) {
    const children = owner._children
    const cleanups = owner._cleanups
    owner._children = null
    owner._cleanups = null
    let error
    let hasError = false
    if (children !== null) {
        for (const child of children) {
            try { child() } catch (e) { if (!hasError) { hasError = true; error = e } }
        }
    }
    if (cleanups !== null) {
        for (const fn of cleanups) {
            try { fn() } catch (e) { if (!hasError) { hasError = true; error = e } }
        }
    }
    if (hasError) throw error
}

/**
 * An owner with no computation of its own: an f-for row or an f-if branch. Effects and
 * onCleanup callbacks created while it renders belong to it, and go when it is disposed.
 */
class RootOwner {
    constructor() {
        this._flags = OWNER
        this._children = null
        this._cleanups = null
    }
}

/** Ends one batch level; the outermost one runs queued effects in passes until none are left. */
function endBatch() {
    if (batchDepth > 1) {
        batchDepth--
        return
    }
    let error
    let hasError = false
    let passes = 0
    while (queueHead !== null) {
        if (++passes > MAX_FLUSH_PASSES) {
            console.warn('[framework] Recursive effect detected: effects kept updating each other; stopping')
            for (let eff = queueHead; eff !== null;) {
                const next = eff._nextQueued
                eff._nextQueued = null
                eff._flags &= ~NOTIFIED
                eff = next
            }
            queueHead = queueTail = null
            break
        }
        let eff = queueHead
        queueHead = queueTail = null
        while (eff !== null) {
            const next = eff._nextQueued
            eff._nextQueued = null
            eff._flags &= ~NOTIFIED
            if (!(eff._flags & DISPOSED)) {
                try {
                    if (needsToRecompute(eff)) eff._run()
                } catch (e) {
                    if (!hasError) {
                        hasError = true
                        error = e
                    }
                }
            }
            eff = next
        }
    }
    batchDepth--
    if (hasError) throw error
}

/** Registers the hook used by components to track effect disposers. */
export function setEffectHook(fn) { onEffectCreated = fn }

/** Registers cleanup work on the effect currently being evaluated. */
export function onCleanup(fn) {
    if (!currentOwner) return
    // Owners allocate their cleanup set on first use; most effects never register one.
    (currentOwner._cleanups ??= new Set()).add(fn)
}

/** Groups signal writes so dependent effects run once after the outer batch ends. */
export function batch(fn) {
    batchDepth++
    try {
        return fn()
    } finally {
        endBatch()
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

const NODE = Symbol('fusee.node')

/** Shared by every signal (called as a method) so each signal doesn't allocate its own closure. */
function clearSubscribers() {
    const node = this[NODE]
    if (node) detachTargets(node)
}

/** Creates a readable/writable reactive accessor, including reactive array helpers. */
export function signal(initialValue) {
    const node = new SignalNode(resolveSignalInitial(initialValue))

    function accessor(value) {
        if (arguments.length === 0) return node._read()
        node._write(value)
    }

    accessor.isSignal = true
    accessor[NODE] = node
    accessor._clearSubscribers = clearSubscribers

    if (Array.isArray(initialValue)) {
        addMutatingArrayMethods(accessor)
        addReactiveArrayMethods(accessor)
    }

    return accessor
}

/** Creates an immediately-running tracked computation and returns its disposer. */
export function effect(fn) {
    const node = new EffectNode(fn, OWNER)
    const owner = currentOwner
    // A nested effect stopped on its own leaves its owner's set, so an owner that lives long
    // does not keep every effect ever stopped under it.
    const dispose = owner === null
        ? () => node._dispose()
        : () => {
            node._dispose()
            if (owner._children !== null) owner._children.delete(dispose)
        }

    if (onEffectCreated) onEffectCreated(dispose)
    if (owner !== null) (owner._children ??= new Set()).add(dispose)

    node._run()
    return dispose
}

/**
 * Creates a tracked computation without component ownership or nested cleanup.
 * Used for leaf DOM bindings (text, attributes, class): effects and onCleanup calls inside it
 * belong to the surrounding owner.
 */
export function microEffect(fn) {
    const node = new EffectNode(fn, 0)
    const dispose = () => node._dispose()

    if (onEffectCreated) onEffectCreated(dispose)

    node._run()
    return dispose
}

/**
 * Framework internal (h.js): creates and runs a leaf binding (see BindingNode). `run` reads
 * `this._dom`, `this._get` and `this._arg`. Returns the binding, which an effects list holds
 * and disposeEffect() disposes, or null when its first run read no signal: nothing can run
 * it again (a constant, or plain values only), so it is not kept.
 */
export function bindingEffect(run, dom, get, arg) {
    const node = new BindingNode(run, dom, get, arg)
    node._run()
    if (node._sources === null) {
        node._flags |= DISPOSED
        return null
    }
    if (onEffectCreated) onEffectCreated(node)
    return node
}

/**
 * Disposes one entry of an effects list. Lists hold cleanup functions (effect(),
 * microEffect(), event listeners, components) and leaf bindings from bindingEffect().
 */
export function disposeEffect(entry) {
    if (typeof entry === 'function') entry()
    else if (entry instanceof EffectNode) entry._dispose()
}

/** Creates a lazily recomputed, read-only signal derived from other signals. */
export function computed(fn) {
    const node = new ComputedNode(fn)

    function accessor() {
        if (arguments.length === 0) return node._get()
        console.warn('[framework] computed() is read-only')
    }

    accessor.dispose = () => node._dispose()
    accessor.isSignal = true
    accessor.readonly = true
    addReactiveArrayMethods(accessor)

    return accessor
}

/**
 * A per-key node of selector(). When its last reader leaves, it is marked idle and stays in
 * the selector's map instead of being deleted at once: clearing a list unsubscribes every
 * row's key one at a time, and deleting each from the map was most of the selector's share
 * of a clear. The selector drops idle keys together later (sweepKeys). A key read again
 * before then is reused; the selector keeps writing its value meanwhile, so it is current.
 * When the last key in use goes idle (a list was cleared), the map is dropped at once, so a
 * cleared list leaves no keys behind until the selector is used again.
 */
class SelectorKeyNode extends SignalNode {
    constructor(value, key, keys) {
        super(value)
        this._key = key
        this._keys = keys     // the selector's { map, idle, holder } it is counted in; null once dropped
        this._idle = false
    }

    _subscribe(link) {
        if (this._idle) {
            this._idle = false
            if (this._keys !== null) this._keys.idle--
        }
        super._subscribe(link)
    }

    _unsubscribe(link) {
        super._unsubscribe(link)
        if (this._targets === null && !this._idle) {
            this._idle = true
            const keys = this._keys
            // Every key idle: replace the selector's map whole (O(1)). The nodes of the old map
            // keep counting in the old `keys`, which nothing reads any more.
            if (keys !== null && ++keys.idle === keys.map.size && keys.holder.keys === keys) {
                keys.holder.keys = newSelectorKeys(keys.holder)
            }
        }
    }
}

/**
 * Drops a selector's idle keys, when at least half of its keys are idle, so the work is
 * spread over the unsubscribes that made them idle. When every key is idle (a list was
 * cleared), the map is replaced whole instead of emptied key by key; its nodes still count
 * themselves in the old `keys`, which nothing reads any more.
 */
function newSelectorKeys(holder) {
    return { map: new Map(), idle: 0, holder }
}

function sweepKeys(keys) {
    if (keys.idle === 0 || keys.idle * 2 < keys.map.size) return keys
    if (keys.idle === keys.map.size) return newSelectorKeys(keys.holder)
    for (const [key, node] of keys.map) {
        if (node._idle) {
            keys.map.delete(key)
            node._keys = null
        }
    }
    keys.idle = 0
    return keys
}

/**
 * Creates a keyed "is this the one?" check over a source: `isSelected(key)` is true when
 * `equals(key, source())`. Each reader subscribes to its own key only, so when the source
 * changes just the readers of the old and the new key re-run, instead of every reader
 * (Solid's createSelector). Typical use: `const isSelected = selector(selectedId)` and
 * `:class="isSelected(row.id) ? 'active' : ''"` in a list.
 * With a custom `equals`, every key in use is checked on each change.
 */
export function selector(source, equals = Object.is) {
    // holder.keys.map: key -> SelectorKeyNode; .idle: how many of them have no reader (see
    // sweepKeys). The holder lets a key node replace the map when the last key goes idle.
    const holder = { keys: null }
    holder.keys = newSelectorKeys(holder)
    let current
    let initialized = false

    const stop = effect(() => {
        const next = source()
        if (!initialized) {
            initialized = true
            current = next
            return
        }
        const previous = current
        current = next
        if (Object.is(previous, next)) return
        const keys = (holder.keys = sweepKeys(holder.keys))
        const nodes = keys.map
        if (equals === Object.is) {
            nodes.get(previous)?._write(false)
            nodes.get(next)?._write(true)
        } else {
            for (const [key, node] of nodes) node._write(!!equals(key, next))
        }
    })

    function isSelected(key) {
        // Outside a reader: compare with the source directly (never stale inside a batch).
        if (evalContext === null) return !!equals(key, untrack(source))
        // A computed nobody subscribes to does not subscribe to its sources either; it depends
        // on the source itself, so no per-key node is left behind.
        if (!(evalContext._flags & TRACKING)) return !!equals(key, source())
        let node = holder.keys.map.get(key)
        if (node === undefined) {
            const keys = (holder.keys = sweepKeys(holder.keys))
            node = new SelectorKeyNode(!!equals(key, current), key, keys)
            keys.map.set(key, node)
        }
        return node._read()
    }

    isSelected.dispose = () => {
        stop()
        holder.keys = newSelectorKeys(holder)
    }

    return isSelected
}

/** Evaluates a callback without recording signal reads as dependencies. */
export function untrack(fn) {
    const prevContext = evalContext
    evalContext = null
    try {
        return fn()
    } finally {
        evalContext = prevContext
    }
}

/** The owner effects and onCleanup callbacks currently register with (null outside one). */
export function getOwner() {
    return currentOwner
}

/**
 * Framework internal (h.js): renders `fn` untracked, under a new root owner, so the effects
 * and onCleanup callbacks it creates belong to that owner rather than to whatever surrounds it.
 * Sets `holder.root` to the owner, or to null when nothing registered with it (most rows),
 * so the common case keeps nothing extra. Dispose it with disposeRoot().
 */
export function renderInRoot(fn, holder) {
    const root = new RootOwner()
    const prevContext = evalContext
    const prevOwner = currentOwner
    evalContext = null
    currentOwner = root
    try {
        return fn()
    } finally {
        evalContext = prevContext
        currentOwner = prevOwner
        holder.root = root._children === null && root._cleanups === null ? null : root
    }
}

/** Framework internal: disposes a root owner made by renderInRoot() (null is ignored). */
export function disposeRoot(root) {
    if (root === null || root === undefined || root._flags & DISPOSED) return
    root._flags |= DISPOSED
    disposeOwned(root)
}

/**
 * Runs a callback outside any tracking effect and owner, so signal reads are not tracked
 * and effects it creates are not disposed when the surrounding effect re-runs.
 */
export function runDetached(fn) {
    const prevContext = evalContext
    const prevOwner = currentOwner
    evalContext = null
    currentOwner = null
    try {
        return fn()
    } finally {
        evalContext = prevContext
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
    // Effects and onCleanup callbacks the callback creates belong to that call: they go before
    // the next call and when the watcher stops. Not to the watcher's effect, which also re-runs
    // when its source changes to an equal value and the callback is not called.
    const callbackOwner = { root: null }
    const runCallback = (newValue, previousValue) => {
        disposeRoot(callbackOwner.root)
        callbackOwner.root = null
        renderInRoot(() => callback(newValue, previousValue, onCleanup), callbackOwner)
    }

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
            if (immediate) runCallback(newValue, undefined)
            return
        }

        if (!hasWatchChanged(newValue, oldValue, isMultiSource, equals)) {
            return
        }

        const previousValue = oldValue
        oldValue = cloneWatchValue(newValue, isMultiSource)

        runWatchCleanup(cleanupRef)
        runCallback(newValue, previousValue)
    })

    return () => {
        stopEffect()
        runWatchCleanup(cleanupRef)
        disposeRoot(callbackOwner.root)
        callbackOwner.root = null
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