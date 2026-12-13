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

/** Evaluates a template expression against context values and safely unwraps signals. */
export function evaluateExpression(expr, context, extraContext = {}, unwrapSignals = true) {
    const keys = []
    const values = []

    const exprWithoutStrings = expr.replace(/'[^']*'|"[^"]*"/g, ' ')
    const identifiers = new Set(exprWithoutStrings.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/g) || [])

    for (const k in context) {
        if (identifiers.has(k)) {
            keys.push(k)
            const val = context[k]
            values.push(val)
        }
    }

    for (const k in extraContext) {
        if (!keys.includes(k)) {
            keys.push(k)
            values.push(extraContext[k])
        }
    }

    try {
        const isMultiStatement = expr.includes(';') || expr.includes('console.')
        // Bindings read every signal as its value; handlers (unwrapSignals false) only loop
        // variables. Multi-statement bindings are run as written.
        const keysToUnwrap = unwrapSignals
            ? (isMultiStatement ? [] : keys)
            : keys.filter((_, i) => LOOP_VARS.has(values[i]))
        const unwrapStatements = keysToUnwrap.map(id =>
            `const __${id} = typeof ${id} === 'function' && ${id}.isSignal ? ${id}() : ${id};`
        ).join('\n')
        const wrappedExpr = keysToUnwrap.length ? renameUnwrapped(expr, new Set(keysToUnwrap)) : expr
        const body = (unwrapStatements ? unwrapStatements + '\n' : '') + (isMultiStatement ? wrappedExpr : `return ${wrappedExpr}`)
        const fn = new Function(...keys, body)
        return fn(...values)
    } catch (e) {
        console.warn(`[framework] Error evaluating "${expr}":`, e)
        return ''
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
