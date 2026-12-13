import { batch } from './signal.js'
import { evaluateExpression } from './evaluator.js'

export const DELEGATED_EVENTS = new Set([
    'beforeinput',
    'click',
    'dblclick',
    'contextmenu',
    'focusin',
    'focusout',
    'input',
    'keydown',
    'keyup',
    'mousedown',
    'mousemove',
    'mouseout',
    'mouseover',
    'mouseup',
    'pointerdown',
    'pointermove',
    'pointerout',
    'pointerover',
    'pointerup',
    'touchend',
    'touchmove',
    'touchstart'
])

// Handlers live on the elements themselves, under one symbol per event type: a dispatch
// reads one property per node of the event path, whatever the number of handlers.
// A slot holds a handler, or an array of them when one element has several.
const handlerKeys = new Map()
// Registered handlers per event type, to add and remove the document listener.
const registrationCounts = new Map()
const documentListeners = new Map()

/** The symbol under which an element stores its handlers for one event type. */
function handlerKey(eventType) {
    let key = handlerKeys.get(eventType)
    if (key === undefined) {
        key = Symbol(`fusee.on.${eventType}`)
        handlerKeys.set(eventType, key)
    }
    return key
}

// Shadow roots registered through installDelegationRoot(), each with its attached handlers.
const delegationRoots = new Set()
// Hosts of closed shadow roots: the document cannot see past them in composedPath().
const closedHosts = new WeakSet()
// Events already dispatched, so a root and the document never both run the same event.
const handledEvents = new WeakSet()

/** Reports whether an event type is handled through document delegation. */
export function isDelegatedEvent(eventName) {
    return DELEGATED_EVENTS.has(eventName.toLowerCase())
}

/** Walks the event path from the target outwards and runs each element's delegated handlers. */
function dispatchDelegated(e, eventType) {
    if (!registrationCounts.get(eventType)) return
    const key = handlerKeys.get(eventType)

    handledEvents.add(e)

    const path = typeof e.composedPath === 'function' ? e.composedPath() : []
    if (path.length > 0) {
        for (const node of path) {
            if (node === document.body || node === document.documentElement || node === document) break
            runHandlers(node, key, e)
        }
        return
    }

    let target = e.target
    while (target && target !== document.body && target !== document.documentElement) {
        runHandlers(target, key, e)
        target = target.parentNode
    }
}

/**
 * Runs the handlers stored on one element, in registration order. As with addEventListener,
 * a handler removed while the event is being dispatched does not run; one added does not run
 * either (the list is copied first).
 */
function runHandlers(element, key, e) {
    const slot = element[key]
    if (slot === undefined) return
    if (typeof slot === 'function') {
        slot(e)
        return
    }
    for (const handler of slot.slice()) {
        const live = element[key]
        if (live === handler || (Array.isArray(live) && live.includes(handler))) handler(e)
    }
}

/**
 * Capture-phase handler shared by the document and shadow roots. Skips events whose
 * visible target is a closed-root host: a listener deeper in the tree sees the real
 * target and handles the event in correct bubbling order.
 */
function createCaptureHandler(eventType) {
    return (e) => {
        if (delegationRoots.size > 0 && handledEvents.has(e)) return
        const path = typeof e.composedPath === 'function' ? e.composedPath() : []
        const visibleTarget = path.length > 0 ? path[0] : e.target
        if (closedHosts.has(visibleTarget)) return
        dispatchDelegated(e, eventType)
    }
}

/** Fallback on a closed-root host for events targeting the host itself, which never enter its root. */
function createHostHandler(eventType) {
    return (e) => {
        if (handledEvents.has(e)) return
        dispatchDelegated(e, eventType)
    }
}

/** Attaches the listeners for one event type to a registered shadow root. */
function attachRootListener(rootEntry, eventType) {
    if (rootEntry.handlers.has(eventType)) return

    const rootHandler = createCaptureHandler(eventType)
    rootEntry.root.addEventListener(eventType, rootHandler, true)

    let hostHandler = null
    if (rootEntry.closed) {
        hostHandler = createHostHandler(eventType)
        rootEntry.host.addEventListener(eventType, hostHandler)
    }

    rootEntry.handlers.set(eventType, { rootHandler, hostHandler })
}

/** Removes the listeners for one event type from a registered shadow root. */
function detachRootListener(rootEntry, eventType) {
    const attached = rootEntry.handlers.get(eventType)
    if (!attached) return

    rootEntry.root.removeEventListener(eventType, attached.rootHandler, true)
    if (attached.hostHandler) {
        rootEntry.host.removeEventListener(eventType, attached.hostHandler)
    }
    rootEntry.handlers.delete(eventType)
}

/**
 * Makes delegated events work inside a shadow root. Open roots already work through
 * composedPath(); closed roots need this, because the document only sees their host.
 * Returns a function that unregisters the root.
 */
export function installDelegationRoot(root) {
    const host = root.host
    const rootEntry = {
        root,
        host,
        closed: root.mode === 'closed',
        handlers: new Map()
    }

    if (rootEntry.closed) closedHosts.add(host)
    delegationRoots.add(rootEntry)

    for (const eventType of documentListeners.keys()) {
        attachRootListener(rootEntry, eventType)
    }

    return function uninstall() {
        for (const eventType of [...rootEntry.handlers.keys()]) {
            detachRootListener(rootEntry, eventType)
        }
        delegationRoots.delete(rootEntry)
        if (rootEntry.closed) closedHosts.delete(host)
    }
}

/** Installs one capturing document listener for a delegated event type. */
function ensureDocumentListener(eventType) {
    if (documentListeners.has(eventType)) {
        return
    }

    const handler = createCaptureHandler(eventType)

    document.addEventListener(eventType, handler, true)
    documentListeners.set(eventType, handler)

    for (const rootEntry of delegationRoots) {
        attachRootListener(rootEntry, eventType)
    }
}

/**
 * Registers an element handler for a delegated event and returns its cleanup.
 * `options.handlerState` (only for debounce/throttle handlers) holds timers the cleanup cancels.
 */
export function registerDelegatedEvent(element, eventType, handler, options = {}) {
    const handlerState = options.handlerState || null
    const normalizedEvent = eventType.toLowerCase()
    const key = handlerKey(normalizedEvent)

    ensureDocumentListener(normalizedEvent)
    registrationCounts.set(normalizedEvent, (registrationCounts.get(normalizedEvent) || 0) + 1)

    const slot = element[key]
    if (slot === undefined) element[key] = handler
    else if (typeof slot === 'function') element[key] = [slot, handler]
    else slot.push(handler)

    let active = true
    return function cleanup() {
        if (!active) return
        active = false

        if (handlerState) {
            if (handlerState.timeoutId) {
                clearTimeout(handlerState.timeoutId)
                handlerState.timeoutId = null
            }
            if (handlerState.throttleTimeoutId) {
                clearTimeout(handlerState.throttleTimeoutId)
                handlerState.throttleTimeoutId = null
            }
        }

        // Set to undefined rather than deleted: `delete` would turn every element of a large
        // list into a slow dictionary-mode object, which made clearing rows slower.
        const current = element[key]
        if (current === handler) {
            element[key] = undefined
        } else if (Array.isArray(current)) {
            const index = current.indexOf(handler)
            if (index !== -1) current.splice(index, 1)
            if (current.length === 1) element[key] = current[0]
            else if (current.length === 0) element[key] = undefined
        }

        const remaining = registrationCounts.get(normalizedEvent) - 1
        if (remaining > 0) {
            registrationCounts.set(normalizedEvent, remaining)
            return
        }
        registrationCounts.delete(normalizedEvent)
        const docHandler = documentListeners.get(normalizedEvent)
        if (docHandler) {
            document.removeEventListener(normalizedEvent, docHandler, true)
            documentListeners.delete(normalizedEvent)
        }
        for (const rootEntry of delegationRoots) {
            detachRootListener(rootEntry, normalizedEvent)
        }
    }
}

const KEY_MODIFIERS = ['enter', 'escape', 'tab', 'space', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright']

/** Whether a modifier list needs per-handler timer state (debounce or throttle). */
export function needsHandlerState(modifiers) {
    return modifiers.includes('debounce') || modifiers.includes('throttle')
}

/**
 * Builds an event callback with modifier, keyboard, debounce, and throttle behavior.
 * Modifiers are read once here, not on every event. A handler without modifiers is just the
 * batched call: no timer state is allocated for it.
 */
export function createEventHandler(handler, modifiers, context, expr, state = null) {
    let debounceMs = 0
    let throttleMs = 0

    const parseDuration = (idx) => {
        const next = modifiers[idx + 1]
        if (next && /^\d/.test(next)) {
            if (next.endsWith('ms')) return parseInt(next) || 250
            if (next.endsWith('s')) return (parseFloat(next) || 0.25) * 1000
        }
        return 250
    }

    const debounceIdx = modifiers.indexOf('debounce')
    if (debounceIdx > -1) debounceMs = parseDuration(debounceIdx)

    const throttleIdx = modifiers.indexOf('throttle')
    if (throttleIdx > -1) throttleMs = parseDuration(throttleIdx)

    const executeLogic = typeof handler === 'function'
        ? (e) => { batch(() => { handler(e) }) }
        : (e) => { batch(() => { evaluateExpression(expr, context, { $event: e }, false) }) }

    const prevent = modifiers.includes('prevent')
    const stop = modifiers.includes('stop')
    const self = modifiers.includes('self')
    const keyModifiers = modifiers.filter(m => KEY_MODIFIERS.includes(m))

    if (!prevent && !stop && !self && keyModifiers.length === 0 && debounceMs === 0 && throttleMs === 0) {
        return executeLogic
    }

    let timeoutId = null
    let throttleTimeoutId = null
    let lastRun = 0

    return (e) => {
        if (prevent) e.preventDefault()
        if (stop) e.stopPropagation()
        if (self && e.target !== e.currentTarget) return

        if (keyModifiers.length > 0 && e instanceof KeyboardEvent) {
            const key = e.key.toLowerCase()
            const match = keyModifiers.some(m => {
                if (m === 'escape') return key === 'escape' || key === 'esc'
                if (m === 'space') return key === ' ' || key === 'spacebar'
                return key === m
            })
            if (!match) return
        }

        if (throttleMs > 0) {
            const now = Date.now()
            const remaining = throttleMs - (now - lastRun)

            if (remaining <= 0) {
                if (state && state.throttleTimeoutId) clearTimeout(state.throttleTimeoutId)
                else clearTimeout(throttleTimeoutId)
                lastRun = now
                executeLogic(e)
            } else {
                if (state && state.throttleTimeoutId) clearTimeout(state.throttleTimeoutId)
                else clearTimeout(throttleTimeoutId)
                const newTimeoutId = setTimeout(() => {
                    lastRun = Date.now()
                    executeLogic(e)
                }, remaining)
                if (state) state.throttleTimeoutId = newTimeoutId
                else throttleTimeoutId = newTimeoutId
            }
            if (state) state.lastRun = lastRun
            return
        }

        if (debounceMs > 0) {
            if (state && state.timeoutId) clearTimeout(state.timeoutId)
            else clearTimeout(timeoutId)
            const newTimeoutId = setTimeout(() => executeLogic(e), debounceMs)
            if (state) state.timeoutId = newTimeoutId
            else timeoutId = newTimeoutId
        } else {
            executeLogic(e)
        }
    }
}
