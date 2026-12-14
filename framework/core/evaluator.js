export const MUSTACHE_RE = /\{\{\s*(.+?)\s*\}\}/

const SENSITIVE_ATTRS = ['href', 'src', 'srcset', 'formaction', 'xlink:href', 'data']
const DANGEROUS_SCHEMES = /^(javascript|data|vbscript|file):/i

// f-for item, key and index signals of string templates. Handlers keep component signals as
// signals (`count(count() + 1)`) but read loop variables as values (`pick(row.id)`), like
// compiled templates.
const LOOP_VARS = new WeakSet()

/** Marks an f-for variable signal; returns it. */
export function loopVar(sig) {
    LOOP_VARS.add(sig)
    return sig
}

// --- Expression compilation ----------------------------------------------------------
// An expression's identifiers, its shape and the function built for it depend only on the
// expression text and on the names in scope, never on their values. Both are worked out
// once and reused: without this, every binding of every row built a `new Function` and
// rescanned the expression on creation and on each update.

const STRINGS_RE = /'[^']*'|"[^"]*"/g
const IDENTIFIER_RE = /[a-zA-Z_$][a-zA-Z0-9_$]*/g

// A template holds a fixed set of expressions, so these caches stay small. The caps only
// bound a caller that builds expressions at runtime; passing them drops the caches, which
// costs one recompilation per expression still in use.
const MAX_EXPRESSIONS = 4096
const MAX_VARIANTS = 64

/** expression text -> { identifiers, isMultiStatement, variants } */
const analysed = new Map()

function analyse(expr) {
    let entry = analysed.get(expr)
    if (entry !== undefined) return entry

    const withoutStrings = expr.replace(STRINGS_RE, ' ')
    entry = {
        identifiers: new Set(withoutStrings.match(IDENTIFIER_RE) || []),
        // Bindings read every signal as its value; multi-statement bindings are run as written.
        isMultiStatement: expr.includes(';') || expr.includes('console.'),
        variants: new Map()
    }

    if (analysed.size >= MAX_EXPRESSIONS) analysed.clear()
    analysed.set(expr, entry)
    return entry
}

/**
 * Builds the function for one expression, one parameter list and one set of names read as
 * values. `signature` identifies all three, so a cached function is always the one this
 * call would have built. A function that fails to compile is not cached: as before, a
 * broken expression warns on every evaluation.
 */
function build(entry, expr, keys, values, signature, unwrapSignals) {
    const keysToUnwrap = unwrapSignals
        ? (entry.isMultiStatement ? [] : keys)
        : keys.filter((_, i) => LOOP_VARS.has(values[i]))
    const unwrapStatements = keysToUnwrap.map(id =>
        `const __${id} = typeof ${id} === 'function' && ${id}.isSignal ? ${id}() : ${id};`
    ).join('\n')
    const wrappedExpr = keysToUnwrap.length ? renameUnwrapped(expr, new Set(keysToUnwrap)) : expr
    const body = (unwrapStatements ? unwrapStatements + '\n' : '') +
        (entry.isMultiStatement ? wrappedExpr : `return ${wrappedExpr}`)

    const fn = new Function(...keys, body)
    if (entry.variants.size >= MAX_VARIANTS) entry.variants.clear()
    entry.variants.set(signature, fn)
    return fn
}

/**
 * Collects the context values an expression reads, in the order the function expects them,
 * and the signature of that parameter list. Written into `keys` and `values`.
 */
function collect(entry, context, extraContext, unwrapSignals, keys, values) {
    const identifiers = entry.identifiers
    // '=' every name read as a value, '!' none (multi-statement), '@' only the loop
    // variables, which depends on the values and so is marked name by name.
    let signature = unwrapSignals ? (entry.isMultiStatement ? '!' : '=') : '@'

    for (const k in context) {
        if (identifiers.has(k)) {
            const value = context[k]
            keys.push(k)
            values.push(value)
            signature += unwrapSignals || !LOOP_VARS.has(value) ? `${k},` : `*${k},`
        }
    }

    for (const k in extraContext) {
        if (!keys.includes(k)) {
            const value = extraContext[k]
            keys.push(k)
            values.push(value)
            signature += unwrapSignals || !LOOP_VARS.has(value) ? `${k},` : `*${k},`
        }
    }

    return signature
}

/** Evaluates a template expression against context values and safely unwraps signals. */
export function evaluateExpression(expr, context, extraContext = {}, unwrapSignals = true) {
    const entry = analyse(expr)
    const keys = []
    const values = []
    const signature = collect(entry, context, extraContext, unwrapSignals, keys, values)

    try {
        const fn = entry.variants.get(signature) ?? build(entry, expr, keys, values, signature, unwrapSignals)
        return fn(...values)
    } catch (e) {
        console.warn(`[framework] Error evaluating "${expr}":`, e)
        return ''
    }
}

/**
 * Prepares one binding's expression for repeated evaluation. The returned function takes
 * the context and evaluates against it; the names in scope and the compiled function are
 * resolved on the first call and kept while the binding reads the same context object,
 * which is what every binding a template creates does. A binding that is handed a
 * different context, or extra names, falls back to the full lookup.
 */
export function prepareExpression(expr, unwrapSignals = true) {
    const entry = analyse(expr)
    // A handler's function depends on which of its names hold loop variables, which the
    // values decide, so only bindings keep theirs.
    const reusable = unwrapSignals
    let boundContext = null
    let boundKeys = null
    let boundFn = null

    return function evaluate(context, extraContext) {
        if (reusable && context === boundContext && extraContext === undefined) {
            const keys = boundKeys
            const values = new Array(keys.length)
            for (let i = 0; i < keys.length; i++) values[i] = context[keys[i]]
            try {
                return boundFn(...values)
            } catch (e) {
                console.warn(`[framework] Error evaluating "${expr}":`, e)
                return ''
            }
        }

        const keys = []
        const values = []
        const signature = collect(entry, context, extraContext, unwrapSignals, keys, values)

        try {
            const fn = entry.variants.get(signature) ?? build(entry, expr, keys, values, signature, unwrapSignals)
            if (reusable && extraContext === undefined) {
                boundContext = context
                boundKeys = keys
                boundFn = fn
            }
            return fn(...values)
        } catch (e) {
            console.warn(`[framework] Error evaluating "${expr}":`, e)
            return ''
        }
    }
}

const ID_START = /[A-Za-z_$À-￿]/
const ID_CHAR = /[\w$À-￿]/
// A name that is called, or reads a resource's state, keeps the signal itself.
const KEEPS_SIGNAL = /^\s*(?:\(|\.(?:loading|error|isFetching)\b)/

/**
 * Renames the free uses of `names` in `expr` to `__name` (their unwrapped values). Text in
 * strings, property names (`row.id`) and object keys are left alone, and `{ name }` becomes
 * `{ name: __name }`.
 */
function renameUnwrapped(expr, names) {
    const n = expr.length
    const stack = []
    let out = ''
    let i = 0
    let prev = ''

    const template = () => {
        out += '`'
        i++
        while (i < n) {
            const c = expr[i]
            if (c === '\\') {
                out += expr.slice(i, i + 2)
                i += 2
            } else if (c === '`') {
                out += c
                i++
                break
            } else if (c === '$' && expr[i + 1] === '{') {
                out += '${'
                i += 2
                prev = '{'
                const saved = stack.splice(0)
                code(true)
                stack.push(...saved)
            } else {
                out += c
                i++
            }
        }
        prev = '`'
    }

    const code = (inTemplate) => {
        while (i < n) {
            const c = expr[i]
            if (c === "'" || c === '"') {
                let j = i + 1
                while (j < n && expr[j] !== c) j += expr[j] === '\\' ? 2 : 1
                out += expr.slice(i, j + 1)
                i = j + 1
                prev = c
            } else if (c === '`') {
                template()
            } else if (/\s/.test(c)) {
                out += c
                i++
            } else if (c >= '0' && c <= '9') {
                let j = i
                while (j < n && /[\w.$]/.test(expr[j])) j++
                out += expr.slice(i, j)
                i = j
                prev = '0'
            } else if (ID_START.test(c)) {
                let j = i
                while (j < n && ID_CHAR.test(expr[j])) j++
                const id = expr.slice(i, j)
                const rest = expr.slice(j)
                const member = prev === '.' && expr.slice(i - 3, i) !== '...'
                const keyPosition = stack[stack.length - 1] === 'object' && (prev === '{' || prev === ',')
                if (member || !names.has(id) || KEEPS_SIGNAL.test(rest) || (keyPosition && /^\s*:/.test(rest))) {
                    out += id
                } else if (keyPosition && /^\s*[,}]/.test(rest)) {
                    out += `${id}: __${id}`
                } else {
                    out += '__' + id
                }
                i = j
                prev = 'x'
            } else {
                if (c === '}' && inTemplate && stack.length === 0) {
                    out += c
                    i++
                    return
                }
                if (c === '(' || c === '[') stack.push(c)
                else if (c === '{') stack.push(prev === ')' || prev === '>' || prev === ';' ? 'block' : 'object')
                else if (c === ')' || c === ']' || c === '}') stack.pop()
                out += c
                i++
                prev = c
            }
        }
    }

    code(false)
    return out
}

/** Splits mustache text into static segments and dynamic expression parts. */
export function parseInterpolation(str) {
    const parts = []
    let i = 0
    let lastIndex = 0

    while (i < str.length) {
        if (str[i] === '{' && str[i+1] === '{') {
            if (i > 0 && str[i-1] === '\\') {
                if (i - 1 > lastIndex) {
                    parts.push({ type: 'static', value: str.slice(lastIndex, i - 1) })
                }
                parts.push({ type: 'static', value: '{{' })
                i += 2
                lastIndex = i
                continue
            }

            if (i > lastIndex) {
                parts.push({ type: 'static', value: str.slice(lastIndex, i) })
            }

            let start = i + 2
            let j = start
            let braceLevel = 0
            let inString = false
            let stringChar = null

            while (j < str.length) {
                const char = str[j]
                
                if (inString) {
                    if (char === '\\') {
                        j += 2
                        continue
                    }
                    if (char === stringChar) {
                        inString = false
                    }
                    j++
                    continue
                }

                if (char === "'" || char === '"' || char === '`') {
                    inString = true
                    stringChar = char
                    j++
                    continue
                }

                if (char === '{') {
                    braceLevel++
                    j++
                    continue
                }

                if (char === '}') {
                    if (braceLevel > 0) {
                        braceLevel--
                        j++
                        continue
                    } else if (j + 1 < str.length && str[j+1] === '}') {
                        const key = str.slice(start, j).trim()
                        parts.push({ type: 'dynamic', key })
                        i = j + 2
                        lastIndex = i
                        break
                    }
                }

                j++
            }

            if (j >= str.length) {
                parts.push({ type: 'static', value: '{{' })
                i += 2
                lastIndex = i
                continue
            }

        } else {
            i++
        }
    }

    if (lastIndex < str.length) {
        parts.push({ type: 'static', value: str.slice(lastIndex) })
    }

    return parts
}

/** Replaces dangerous URL-like attribute schemes with a harmless blank URL. */
export function sanitizeAttr(name, value) {
    const attrName = name.toLowerCase()
    if (SENSITIVE_ATTRS.includes(attrName)) {
        const trimmed = value.trim()
        if (DANGEROUS_SCHEMES.test(trimmed)) {
            console.warn(`[framework] Blocked potential XSS on ${name}: "${value}"`)
            return 'about:blank'
        }
    }
    return value
}
