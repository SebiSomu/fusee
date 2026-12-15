// Package evalexpr provides a small, safe expression interpreter for Fusée
// template expressions, evaluated against plain data on the server. It handles:
//   - Identifiers and member access (a.b.c), optional chaining (a?.b, a?.[k], f?.())
//   - Index access (a[0], a["key"])
//   - Calls: Go functions in the scope, arrow functions (x => x.done, (a, b) => a + b),
//     a small set of string, array and number methods, and Math, String, Number, Boolean
//   - Arithmetic: +, -, *, /, %; unary -, +, !, typeof
//   - Comparison: ==, !=, ===, !==, <, <=, >, >=
//   - Logical: &&, ||, ?? (short-circuit: the skipped side is not run)
//   - Ternary: cond ? a : b
//   - String, template (`n-${name}`), array and object literals ({ on: x, off })
//
// Signals are plain values here, so a call with no arguments on a value that is not a
// function returns the value: `count()` and a row's `row().label` read like on the client.
// An expression must be read to its end; anything left over is an error.
//
// No code-execution path exists here — this is intentionally safer than
// JS's new Function() approach, since Go has no eval capability anyway.
package evalexpr

import (
	"fmt"
	"math"
	"reflect"
	"strconv"
	"strings"
)

// Scope is the data context passed to Eval. Keys are variable names.
type Scope map[string]any

// Eval evaluates a template expression string against the given scope.
// It returns the computed value (string, float64, bool, []any, map[string]any, nil, or a
// function value).
func Eval(expr string, scope Scope) (any, error) {
	expr = strings.TrimSpace(expr)
	if expr == "" {
		return nil, nil
	}
	v, err := evalAll(expr, scope)
	if err != nil {
		return nil, fmt.Errorf("evalexpr: %w (in %q)", err, expr)
	}
	return v, nil
}

// EvalBool evaluates an expression and coerces the result to bool.
func EvalBool(expr string, scope Scope) (bool, error) {
	v, err := Eval(expr, scope)
	if err != nil {
		return false, err
	}
	return truthy(v), nil
}

// evalAll parses and evaluates src as one whole expression.
func evalAll(src string, scope Scope) (any, error) {
	p := &parser{input: src, scope: scope}
	v, err := p.parseTernary()
	if err != nil {
		return nil, err
	}
	p.skipWS()
	if p.pos < len(p.input) {
		return nil, fmt.Errorf("unexpected %q", p.input[p.pos:])
	}
	return v, nil
}

// ─── parser ──────────────────────────────────────────────────────────────────
//
// The parser evaluates as it reads. In dry mode (`dry > 0`: the side a ternary, &&, ||
// or ?? does not take, and the body of an arrow function while it is being read) it
// reads the same grammar but calls nothing, so nothing runs that JavaScript would skip.

type parser struct {
	input string
	pos   int
	scope Scope
	dry   int
}

func (p *parser) skipWS() {
	for p.pos < len(p.input) && isWS(p.input[p.pos]) {
		p.pos++
	}
}

func (p *parser) peekStr(s string) bool {
	p.skipWS()
	return strings.HasPrefix(p.input[p.pos:], s)
}

func (p *parser) consumeStr(s string) bool {
	if p.peekStr(s) {
		p.pos += len(s)
		return true
	}
	return false
}

func (p *parser) peekByte(b byte) bool {
	p.skipWS()
	return p.pos < len(p.input) && p.input[p.pos] == b
}

func (p *parser) expect(b byte) error {
	if !p.peekByte(b) {
		if p.pos >= len(p.input) {
			return fmt.Errorf("expected %q, got end of expression", b)
		}
		return fmt.Errorf("expected %q at %q", b, p.input[p.pos:])
	}
	p.pos++
	return nil
}

// skipped parses one operand without running anything (see dry mode above).
func (p *parser) skipped(parse func() (any, error)) error {
	p.dry++
	_, err := parse()
	p.dry--
	return err
}

// ─── grammar (recursive-descent) ─────────────────────────────────────────────

// ternary: nullCoalesce ( '?' ternary ':' ternary )?
func (p *parser) parseTernary() (any, error) {
	cond, err := p.parseNullCoalesce()
	if err != nil {
		return nil, err
	}
	if !p.peekByte('?') {
		return cond, nil
	}
	p.pos++
	var yes, no any
	if truthy(cond) {
		if yes, err = p.parseTernary(); err != nil {
			return nil, err
		}
		if err = p.expect(':'); err != nil {
			return nil, err
		}
		if err = p.skipped(p.parseTernary); err != nil {
			return nil, err
		}
		return yes, nil
	}
	if err = p.skipped(p.parseTernary); err != nil {
		return nil, err
	}
	if err = p.expect(':'); err != nil {
		return nil, err
	}
	if no, err = p.parseTernary(); err != nil {
		return nil, err
	}
	return no, nil
}

// nullCoalesce: or ( '??' or )*
func (p *parser) parseNullCoalesce() (any, error) {
	left, err := p.parseOr()
	if err != nil {
		return nil, err
	}
	for p.consumeStr("??") {
		if left != nil {
			if err := p.skipped(p.parseOr); err != nil {
				return nil, err
			}
			continue
		}
		if left, err = p.parseOr(); err != nil {
			return nil, err
		}
	}
	return left, nil
}

// or: and ( '||' and )*
func (p *parser) parseOr() (any, error) {
	left, err := p.parseAnd()
	if err != nil {
		return nil, err
	}
	for p.consumeStr("||") {
		if truthy(left) {
			if err := p.skipped(p.parseAnd); err != nil {
				return nil, err
			}
			continue
		}
		if left, err = p.parseAnd(); err != nil {
			return nil, err
		}
	}
	return left, nil
}

// and: equality ( '&&' equality )*
func (p *parser) parseAnd() (any, error) {
	left, err := p.parseEquality()
	if err != nil {
		return nil, err
	}
	for p.consumeStr("&&") {
		if !truthy(left) {
			if err := p.skipped(p.parseEquality); err != nil {
				return nil, err
			}
			continue
		}
		if left, err = p.parseEquality(); err != nil {
			return nil, err
		}
	}
	return left, nil
}

// equality: comparison ( ('==='|'=='|'!=='|'!=') comparison )*
func (p *parser) parseEquality() (any, error) {
	left, err := p.parseComparison()
	if err != nil {
		return nil, err
	}
	for {
		var op string
		switch {
		case p.consumeStr("==="):
			op = "==="
		case p.consumeStr("!=="):
			op = "!=="
		case p.peekStr("==") && !p.peekStr("=>"):
			p.pos += 2
			op = "=="
		case p.consumeStr("!="):
			op = "!="
		default:
			return left, nil
		}
		right, err := p.parseComparison()
		if err != nil {
			return nil, err
		}
		switch op {
		case "===":
			left = strictEq(left, right)
		case "!==":
			left = !strictEq(left, right)
		case "==":
			left = looseEq(left, right)
		default:
			left = !looseEq(left, right)
		}
	}
}

// comparison: addition ( ('<='|'>='|'<'|'>') addition )*
func (p *parser) parseComparison() (any, error) {
	left, err := p.parseAddition()
	if err != nil {
		return nil, err
	}
	for {
		var op string
		switch {
		case p.consumeStr("<="):
			op = "<="
		case p.consumeStr(">="):
			op = ">="
		case p.peekByte('<'):
			p.pos++
			op = "<"
		case p.peekByte('>'):
			p.pos++
			op = ">"
		default:
			return left, nil
		}
		right, err := p.parseAddition()
		if err != nil {
			return nil, err
		}
		c, ok := compareOp(left, right)
		switch op {
		case "<=":
			left = ok && c <= 0
		case ">=":
			left = ok && c >= 0
		case "<":
			left = ok && c < 0
		default:
			left = ok && c > 0
		}
	}
}

// addition: multiplication ( ('+'|'-') multiplication )*
func (p *parser) parseAddition() (any, error) {
	left, err := p.parseMultiplication()
	if err != nil {
		return nil, err
	}
	for {
		p.skipWS()
		if p.pos >= len(p.input) {
			return left, nil
		}
		c := p.input[p.pos]
		if c != '+' && c != '-' {
			return left, nil
		}
		p.pos++
		right, err := p.parseMultiplication()
		if err != nil {
			return nil, err
		}
		if c == '+' {
			left = addValues(left, right)
		} else {
			left = numOp(left, right, func(a, b float64) float64 { return a - b })
		}
	}
}

// multiplication: unary ( ('*'|'/'|'%') unary )*
func (p *parser) parseMultiplication() (any, error) {
	left, err := p.parseUnary()
	if err != nil {
		return nil, err
	}
	for {
		p.skipWS()
		if p.pos >= len(p.input) {
			return left, nil
		}
		c := p.input[p.pos]
		if c != '*' && c != '/' && c != '%' {
			return left, nil
		}
		p.pos++
		right, err := p.parseUnary()
		if err != nil {
			return nil, err
		}
		switch c {
		case '*':
			left = numOp(left, right, func(a, b float64) float64 { return a * b })
		case '/':
			left = numOp(left, right, func(a, b float64) float64 { return a / b })
		default:
			left = numOp(left, right, func(a, b float64) float64 {
				if b == 0 {
					return math.NaN()
				}
				return math.Mod(a, b)
			})
		}
	}
}

// unary: ('!'|'-'|'+'|'typeof') unary | postfix
func (p *parser) parseUnary() (any, error) {
	p.skipWS()
	if p.pos < len(p.input) {
		switch p.input[p.pos] {
		case '!':
			p.pos++
			v, err := p.parseUnary()
			if err != nil {
				return nil, err
			}
			return !truthy(v), nil
		case '-', '+':
			neg := p.input[p.pos] == '-'
			p.pos++
			v, err := p.parseUnary()
			if err != nil {
				return nil, err
			}
			n, ok := toNumber(v)
			if !ok {
				n = math.NaN()
			}
			if neg {
				return -n, nil
			}
			return n, nil
		}
		if p.keyword("typeof") {
			v, err := p.parseUnary()
			if err != nil {
				return nil, err
			}
			return typeOf(v), nil
		}
	}
	return p.parsePostfix()
}

// keyword consumes `word` when it is a whole word at the current position.
func (p *parser) keyword(word string) bool {
	if !strings.HasPrefix(p.input[p.pos:], word) {
		return false
	}
	end := p.pos + len(word)
	if end < len(p.input) && isIdentPart(p.input[end]) {
		return false
	}
	p.pos = end
	return true
}

// postfix: primary ( '.' ident | '?.' ident | '[' expr ']' | '?.[' expr ']' | '(' args ')' | '?.(' args ')' )*
// A method call (`a.b(...)`) keeps `a` as its receiver.
func (p *parser) parsePostfix() (any, error) {
	val, err := p.parsePrimary()
	if err != nil {
		return nil, err
	}
	for {
		p.skipWS()
		if p.pos >= len(p.input) {
			return val, nil
		}
		optional := false
		// `?.` is optional chaining unless a digit follows (`a ?.5 : 1` is a ternary).
		if strings.HasPrefix(p.input[p.pos:], "?.") && !(p.pos+2 < len(p.input) && isDigit(p.input[p.pos+2])) {
			p.pos += 2
			optional = true
			if val == nil {
				// Short-circuits the rest of the chain, which is still read.
				if err := p.skipped(func() (any, error) { return nil, p.skipChain() }); err != nil {
					return nil, err
				}
				return nil, nil
			}
		}
		p.skipWS()
		if p.pos >= len(p.input) {
			if optional {
				return nil, fmt.Errorf("unexpected end of expression after '?.'")
			}
			return val, nil
		}
		ch := p.input[p.pos]
		switch {
		case ch == '.' && !optional || optional && isIdentStart(ch):
			if !optional {
				p.pos++
			}
			name, err := p.parseIdent()
			if err != nil {
				return nil, err
			}
			if p.peekByte('(') {
				args, err := p.parseArgs()
				if err != nil {
					return nil, err
				}
				if val, err = p.callMethod(val, name, args); err != nil {
					return nil, err
				}
			} else {
				val = memberAccess(val, name)
			}
		case ch == '[':
			p.pos++
			key, err := p.parseTernary()
			if err != nil {
				return nil, err
			}
			if err := p.expect(']'); err != nil {
				return nil, err
			}
			val = indexAccess(val, key)
		case ch == '(':
			args, err := p.parseArgs()
			if err != nil {
				return nil, err
			}
			if val, err = p.call(val, args); err != nil {
				return nil, err
			}
		default:
			if optional {
				return nil, fmt.Errorf("unexpected %q after '?.'", p.input[p.pos:])
			}
			return val, nil
		}
	}
}

// skipChain reads the member, index and call steps of a chain (in dry mode).
func (p *parser) skipChain() error {
	first := true
	for {
		p.skipWS()
		if p.pos >= len(p.input) {
			return nil
		}
		ch := p.input[p.pos]
		switch {
		case first && isIdentStart(ch):
			if _, err := p.parseIdent(); err != nil {
				return err
			}
		case ch == '.' && !(p.pos+1 < len(p.input) && isDigit(p.input[p.pos+1])):
			p.pos++
			if _, err := p.parseIdent(); err != nil {
				return err
			}
		case strings.HasPrefix(p.input[p.pos:], "?.") && !(p.pos+2 < len(p.input) && isDigit(p.input[p.pos+2])):
			p.pos += 2
			first = true
			continue
		case ch == '[':
			p.pos++
			if _, err := p.parseTernary(); err != nil {
				return err
			}
			if err := p.expect(']'); err != nil {
				return err
			}
		case ch == '(':
			if _, err := p.parseArgs(); err != nil {
				return err
			}
		default:
			return nil
		}
		first = false
	}
}

// parseArgs reads `( expr, ... )`.
func (p *parser) parseArgs() ([]any, error) {
	if err := p.expect('('); err != nil {
		return nil, err
	}
	var args []any
	for {
		if p.peekByte(')') {
			p.pos++
			return args, nil
		}
		v, err := p.parseTernary()
		if err != nil {
			return nil, err
		}
		args = append(args, v)
		if p.peekByte(',') {
			p.pos++
			continue
		}
		if err := p.expect(')'); err != nil {
			return nil, err
		}
		return args, nil
	}
}

// primary: literal | '(' expr ')' | arrow function | ident
func (p *parser) parsePrimary() (any, error) {
	p.skipWS()
	if p.pos >= len(p.input) {
		return nil, fmt.Errorf("unexpected end of expression")
	}
	ch := p.input[p.pos]

	if ch == '(' {
		if params, ok := p.arrowParams(); ok {
			return p.parseArrowBody(params)
		}
		p.pos++
		v, err := p.parseTernary()
		if err != nil {
			return nil, err
		}
		if err := p.expect(')'); err != nil {
			return nil, err
		}
		return v, nil
	}
	if ch == '\'' || ch == '"' {
		return p.parseString(ch)
	}
	if ch == '`' {
		return p.parseTemplate()
	}
	if ch == '[' {
		return p.parseArray()
	}
	if ch == '{' {
		return p.parseObject()
	}
	if isDigit(ch) || ch == '.' && p.pos+1 < len(p.input) && isDigit(p.input[p.pos+1]) {
		return p.parseNumber()
	}
	if isIdentStart(ch) {
		start := p.pos
		name, err := p.parseIdent()
		if err != nil {
			return nil, err
		}
		if p.peekStr("=>") {
			return p.parseArrowBody([]string{name})
		}
		p.pos = start
		return p.parseIdentOrKeyword()
	}
	return nil, fmt.Errorf("unexpected character %q", ch)
}

// arrowParams recognises `(a, b) =>` at the current '(' and consumes it.
func (p *parser) arrowParams() ([]string, bool) {
	save := p.pos
	p.pos++ // '('
	var params []string
	for {
		p.skipWS()
		if p.pos < len(p.input) && p.input[p.pos] == ')' {
			p.pos++
			break
		}
		if p.pos >= len(p.input) || !isIdentStart(p.input[p.pos]) {
			p.pos = save
			return nil, false
		}
		name, _ := p.parseIdent()
		params = append(params, name)
		p.skipWS()
		if p.pos < len(p.input) && p.input[p.pos] == ',' {
			p.pos++
			continue
		}
		if p.pos < len(p.input) && p.input[p.pos] == ')' {
			p.pos++
			break
		}
		p.pos = save
		return nil, false
	}
	if !p.peekStr("=>") {
		p.pos = save
		return nil, false
	}
	return params, true
}

// parseArrowBody reads `=> expr` and returns the function. The body is read once in dry
// mode to find where it ends; each call evaluates it with the parameters in scope.
func (p *parser) parseArrowBody(params []string) (any, error) {
	if !p.consumeStr("=>") {
		return nil, fmt.Errorf("expected '=>'")
	}
	p.skipWS()
	if p.peekByte('{') {
		return nil, fmt.Errorf("arrow functions with a block body are not supported")
	}
	start := p.pos
	if err := p.skipped(p.parseTernary); err != nil {
		return nil, err
	}
	return &arrowFn{params: params, body: p.input[start:p.pos], scope: p.scope}, nil
}

func (p *parser) parseString(quote byte) (any, error) {
	p.pos++ // opening quote
	var sb strings.Builder
	for p.pos < len(p.input) {
		c := p.input[p.pos]
		if c == quote {
			p.pos++
			return sb.String(), nil
		}
		if c == '\\' && p.pos+1 < len(p.input) {
			p.pos++
			sb.WriteString(unescape(p.input[p.pos]))
			p.pos++
			continue
		}
		sb.WriteByte(c)
		p.pos++
	}
	return nil, fmt.Errorf("unterminated string")
}

// parseTemplate reads a template literal, evaluating each `${expr}`.
func (p *parser) parseTemplate() (any, error) {
	p.pos++ // '`'
	var sb strings.Builder
	for p.pos < len(p.input) {
		c := p.input[p.pos]
		switch {
		case c == '`':
			p.pos++
			return sb.String(), nil
		case c == '\\' && p.pos+1 < len(p.input):
			p.pos++
			sb.WriteString(unescape(p.input[p.pos]))
			p.pos++
		case c == '$' && p.pos+1 < len(p.input) && p.input[p.pos+1] == '{':
			p.pos += 2
			v, err := p.parseTernary()
			if err != nil {
				return nil, err
			}
			if err := p.expect('}'); err != nil {
				return nil, err
			}
			sb.WriteString(jsString(v))
		default:
			sb.WriteByte(c)
			p.pos++
		}
	}
	return nil, fmt.Errorf("unterminated template literal")
}

func unescape(c byte) string {
	switch c {
	case 'n':
		return "\n"
	case 't':
		return "\t"
	case 'r':
		return "\r"
	case '0':
		return "\x00"
	}
	return string(c)
}

// parseNumber reads digits, an optional fraction and an optional exponent (a sign only
// right after the 'e', so `10-2` is a subtraction).
func (p *parser) parseNumber() (any, error) {
	start := p.pos
	digits := func() {
		for p.pos < len(p.input) && isDigit(p.input[p.pos]) {
			p.pos++
		}
	}
	digits()
	if p.pos < len(p.input) && p.input[p.pos] == '.' {
		p.pos++
		digits()
	}
	if p.pos < len(p.input) && (p.input[p.pos] == 'e' || p.input[p.pos] == 'E') {
		p.pos++
		if p.pos < len(p.input) && (p.input[p.pos] == '+' || p.input[p.pos] == '-') {
			p.pos++
		}
		digits()
	}
	n, err := strconv.ParseFloat(p.input[start:p.pos], 64)
	if err != nil {
		return nil, fmt.Errorf("invalid number %q", p.input[start:p.pos])
	}
	return n, nil
}

func (p *parser) parseArray() (any, error) {
	p.pos++ // '['
	arr := []any{}
	for {
		if p.peekByte(']') {
			p.pos++
			return arr, nil
		}
		v, err := p.parseTernary()
		if err != nil {
			return nil, err
		}
		arr = append(arr, v)
		if p.peekByte(',') {
			p.pos++
			continue
		}
		if err := p.expect(']'); err != nil {
			return nil, err
		}
		return arr, nil
	}
}

// parseObject reads `{ key: value, 'quoted': value, shorthand }`.
func (p *parser) parseObject() (any, error) {
	p.pos++ // '{'
	obj := map[string]any{}
	for {
		if p.peekByte('}') {
			p.pos++
			return obj, nil
		}
		p.skipWS()
		var key string
		shorthandOK := false
		switch c := p.input[p.pos]; {
		case c == '\'' || c == '"':
			v, err := p.parseString(c)
			if err != nil {
				return nil, err
			}
			key = v.(string)
		case isDigit(c):
			v, err := p.parseNumber()
			if err != nil {
				return nil, err
			}
			key = jsString(v)
		default:
			k, err := p.parseIdent()
			if err != nil {
				return nil, err
			}
			key = k
			shorthandOK = true
		}
		if p.peekByte(':') {
			p.pos++
			val, err := p.parseTernary()
			if err != nil {
				return nil, err
			}
			obj[key] = val
		} else if shorthandOK && (p.peekByte(',') || p.peekByte('}')) {
			obj[key] = p.lookup(key)
		} else {
			return nil, fmt.Errorf("expected ':' after object key %q", key)
		}
		if p.peekByte(',') {
			p.pos++
			continue
		}
		if err := p.expect('}'); err != nil {
			return nil, err
		}
		return obj, nil
	}
}

func (p *parser) parseIdentOrKeyword() (any, error) {
	name, err := p.parseIdent()
	if err != nil {
		return nil, err
	}
	switch name {
	case "true":
		return true, nil
	case "false":
		return false, nil
	case "null", "undefined":
		return nil, nil
	case "NaN":
		return math.NaN(), nil
	case "Infinity":
		return math.Inf(1), nil
	}
	return p.lookup(name), nil
}

// lookup reads a name from the scope, then the globals; unknown names are undefined (nil).
func (p *parser) lookup(name string) any {
	if p.scope != nil {
		if v, ok := p.scope[name]; ok {
			return v
		}
	}
	if g, ok := globals[name]; ok {
		return g
	}
	return nil
}

func (p *parser) parseIdent() (string, error) {
	p.skipWS()
	if p.pos >= len(p.input) || !isIdentStart(p.input[p.pos]) {
		if p.pos >= len(p.input) {
			return "", fmt.Errorf("expected identifier, got end of expression")
		}
		return "", fmt.Errorf("expected identifier at %q", p.input[p.pos:])
	}
	start := p.pos
	for p.pos < len(p.input) && isIdentPart(p.input[p.pos]) {
		p.pos++
	}
	return p.input[start:p.pos], nil
}

// ─── calls ───────────────────────────────────────────────────────────────────

// builtinFn is a function the evaluator provides (Math.max, String, ...).
type builtinFn func(args []any) (any, error)

// arrowFn is an arrow function from the expression; it closes over the scope it was read in.
type arrowFn struct {
	params []string
	body   string
	scope  Scope
}

func (f *arrowFn) call(args []any) (any, error) {
	scope := make(Scope, len(f.scope)+len(f.params))
	for k, v := range f.scope {
		scope[k] = v
	}
	for i, name := range f.params {
		if i < len(args) {
			scope[name] = args[i]
		} else {
			scope[name] = nil
		}
	}
	return evalAll(f.body, scope)
}

// call calls `fn`. A value that is not a function, called with no arguments, is returned as
// it is: on the server a signal is its value, so `count()` reads it. Calling undefined, or a
// plain value with arguments, gives undefined (nil) instead of failing the render.
func (p *parser) call(fn any, args []any) (any, error) {
	if p.dry > 0 {
		return nil, nil
	}
	return callValue(fn, args)
}

func callValue(fn any, args []any) (any, error) {
	switch f := fn.(type) {
	case nil:
		return nil, nil
	case *arrowFn:
		return f.call(args)
	case builtinFn:
		return f(args)
	}
	rv := reflect.ValueOf(fn)
	if rv.Kind() != reflect.Func {
		if len(args) == 0 {
			return fn, nil
		}
		return nil, nil
	}
	return callGo(rv, args)
}

// callGo calls a Go function from the scope, converting arguments where Go allows it.
func callGo(fn reflect.Value, args []any) (any, error) {
	t := fn.Type()
	in := make([]reflect.Value, 0, len(args))
	for i := 0; i < len(args) || (!t.IsVariadic() && i < t.NumIn()); i++ {
		var pt reflect.Type
		switch {
		case t.IsVariadic() && i >= t.NumIn()-1:
			pt = t.In(t.NumIn() - 1).Elem()
		case i < t.NumIn():
			pt = t.In(i)
		default:
			continue // extra arguments are dropped, as in JavaScript
		}
		var a any
		if i < len(args) {
			a = args[i]
		}
		v, err := convertArg(a, pt)
		if err != nil {
			return nil, fmt.Errorf("argument %d: %w", i+1, err)
		}
		in = append(in, v)
	}
	out := fn.Call(in)
	if len(out) == 0 {
		return nil, nil
	}
	if last := out[len(out)-1]; last.Type().Implements(reflect.TypeOf((*error)(nil)).Elem()) {
		if !last.IsNil() {
			return nil, last.Interface().(error)
		}
		out = out[:len(out)-1]
		if len(out) == 0 {
			return nil, nil
		}
	}
	return normalize(out[0].Interface()), nil
}

func convertArg(a any, t reflect.Type) (reflect.Value, error) {
	if a == nil {
		return reflect.Zero(t), nil
	}
	v := reflect.ValueOf(a)
	if v.Type().AssignableTo(t) {
		return v, nil
	}
	if v.Type().ConvertibleTo(t) && v.Kind() != reflect.String && t.Kind() != reflect.String {
		return v.Convert(t), nil
	}
	return reflect.Value{}, fmt.Errorf("cannot use %T as %s", a, t)
}

// normalize turns Go numbers into float64, as the rest of the evaluator expects.
func normalize(v any) any {
	if n, ok := goNumber(v); ok {
		return n
	}
	return v
}

// callMethod calls `recv.name(args)`: a function stored on an object, or one of the
// supported string, array and number methods. Unknown methods give undefined (nil).
func (p *parser) callMethod(recv any, name string, args []any) (any, error) {
	if p.dry > 0 {
		return nil, nil
	}
	if m, ok := recv.(map[string]any); ok {
		return callValue(m[name], args)
	}
	switch r := recv.(type) {
	case string:
		return stringMethod(r, name, args)
	case []any:
		return arrayMethod(r, name, args)
	case float64:
		return numberMethod(r, name, args)
	}
	return nil, nil
}

func argString(args []any, i int) string {
	if i < len(args) {
		return jsString(args[i])
	}
	return "undefined"
}

func argInt(args []any, i int, def int) int {
	if i < len(args) && args[i] != nil {
		if n, ok := toNumber(args[i]); ok && !math.IsNaN(n) {
			return int(n)
		}
	}
	return def
}

// sliceBounds resolves JavaScript slice(start, end) indexes against a length.
func sliceBounds(n int, args []any) (int, int) {
	clamp := func(i int) int {
		if i < 0 {
			i += n
		}
		if i < 0 {
			return 0
		}
		if i > n {
			return n
		}
		return i
	}
	start := clamp(argInt(args, 0, 0))
	end := clamp(argInt(args, 1, n))
	if end < start {
		end = start
	}
	return start, end
}

func stringMethod(s, name string, args []any) (any, error) {
	switch name {
	case "toUpperCase":
		return strings.ToUpper(s), nil
	case "toLowerCase":
		return strings.ToLower(s), nil
	case "trim":
		return strings.TrimSpace(s), nil
	case "trimStart":
		return strings.TrimLeft(s, " \t\n\r"), nil
	case "trimEnd":
		return strings.TrimRight(s, " \t\n\r"), nil
	case "includes":
		return strings.Contains(s, argString(args, 0)), nil
	case "startsWith":
		return strings.HasPrefix(s, argString(args, 0)), nil
	case "endsWith":
		return strings.HasSuffix(s, argString(args, 0)), nil
	case "indexOf":
		return float64(strings.Index(s, argString(args, 0))), nil
	case "slice":
		r := []rune(s)
		a, b := sliceBounds(len(r), args)
		return string(r[a:b]), nil
	case "split":
		if len(args) == 0 || args[0] == nil {
			return []any{s}, nil
		}
		parts := strings.Split(s, argString(args, 0))
		out := make([]any, len(parts))
		for i, part := range parts {
			out[i] = part
		}
		return out, nil
	case "replace":
		return strings.Replace(s, argString(args, 0), argString(args, 1), 1), nil
	case "replaceAll":
		return strings.ReplaceAll(s, argString(args, 0), argString(args, 1)), nil
	case "repeat":
		n := argInt(args, 0, 0)
		if n < 0 {
			return nil, fmt.Errorf("invalid count for repeat()")
		}
		return strings.Repeat(s, n), nil
	case "padStart", "padEnd":
		width := argInt(args, 0, 0)
		pad := " "
		if len(args) > 1 {
			pad = argString(args, 1)
		}
		r := []rune(s)
		if pad == "" || len(r) >= width {
			return s, nil
		}
		fill := strings.Repeat(pad, width)
		fill = string([]rune(fill)[:width-len(r)])
		if name == "padStart" {
			return fill + s, nil
		}
		return s + fill, nil
	case "charAt":
		r := []rune(s)
		i := argInt(args, 0, 0)
		if i < 0 || i >= len(r) {
			return "", nil
		}
		return string(r[i]), nil
	case "toString":
		return s, nil
	}
	return nil, nil
}

func arrayMethod(arr []any, name string, args []any) (any, error) {
	var fn any
	if len(args) > 0 {
		fn = args[0]
	}
	each := func(visit func(i int, v, r any) bool) error {
		for i, v := range arr {
			r, err := callValue(fn, []any{v, float64(i)})
			if err != nil {
				return err
			}
			if !visit(i, v, r) {
				return nil
			}
		}
		return nil
	}
	switch name {
	case "map":
		out := make([]any, 0, len(arr))
		err := each(func(_ int, _, r any) bool { out = append(out, r); return true })
		return out, err
	case "filter":
		out := []any{}
		err := each(func(_ int, v, r any) bool {
			if truthy(r) {
				out = append(out, v)
			}
			return true
		})
		return out, err
	case "some":
		found := false
		err := each(func(_ int, _, r any) bool { found = truthy(r); return !found })
		return found, err
	case "every":
		all := true
		err := each(func(_ int, _, r any) bool { all = truthy(r); return all })
		return all, err
	case "find":
		var found any
		err := each(func(_ int, v, r any) bool {
			if truthy(r) {
				found = v
				return false
			}
			return true
		})
		return found, err
	case "findIndex":
		idx := -1
		err := each(func(i int, _, r any) bool {
			if truthy(r) {
				idx = i
				return false
			}
			return true
		})
		return float64(idx), err
	case "includes":
		for _, v := range arr {
			if sameValueZero(v, fn) {
				return true, nil
			}
		}
		return false, nil
	case "indexOf":
		for i, v := range arr {
			if strictEq(v, fn) {
				return float64(i), nil
			}
		}
		return float64(-1), nil
	case "join":
		sep := ","
		if len(args) > 0 && args[0] != nil {
			sep = jsString(args[0])
		}
		parts := make([]string, len(arr))
		for i, v := range arr {
			if v != nil {
				parts[i] = jsString(v)
			}
		}
		return strings.Join(parts, sep), nil
	case "slice":
		a, b := sliceBounds(len(arr), args)
		return append([]any{}, arr[a:b]...), nil
	case "concat":
		out := append([]any{}, arr...)
		for _, a := range args {
			if more, ok := a.([]any); ok {
				out = append(out, more...)
			} else {
				out = append(out, a)
			}
		}
		return out, nil
	case "reverse":
		out := make([]any, len(arr))
		for i, v := range arr {
			out[len(arr)-1-i] = v
		}
		return out, nil
	case "at":
		i := argInt(args, 0, 0)
		if i < 0 {
			i += len(arr)
		}
		if i < 0 || i >= len(arr) {
			return nil, nil
		}
		return arr[i], nil
	}
	return nil, nil
}

func numberMethod(n float64, name string, args []any) (any, error) {
	switch name {
	case "toFixed":
		d := argInt(args, 0, 0)
		if d < 0 || d > 100 {
			return nil, fmt.Errorf("toFixed() digits out of range")
		}
		return strconv.FormatFloat(n, 'f', d, 64), nil
	case "toString":
		return jsString(n), nil
	}
	return nil, nil
}

func mathFn(f func(float64) float64) builtinFn {
	return func(args []any) (any, error) {
		if len(args) == 0 {
			return math.NaN(), nil
		}
		n, ok := toNumber(args[0])
		if !ok {
			return math.NaN(), nil
		}
		return f(n), nil
	}
}

func mathFold(start float64, pick func(a, b float64) float64) builtinFn {
	return func(args []any) (any, error) {
		acc := start
		for _, a := range args {
			n, ok := toNumber(a)
			if !ok || math.IsNaN(n) {
				return math.NaN(), nil
			}
			acc = pick(acc, n)
		}
		return acc, nil
	}
}

// globals are read when a name is not in the scope.
var globals = map[string]any{
	"Math": map[string]any{
		"max":   mathFold(math.Inf(-1), math.Max),
		"min":   mathFold(math.Inf(1), math.Min),
		"abs":   mathFn(math.Abs),
		"floor": mathFn(math.Floor),
		"ceil":  mathFn(math.Ceil),
		"trunc": mathFn(math.Trunc),
		"sqrt":  mathFn(math.Sqrt),
		"sign": mathFn(func(x float64) float64 {
			switch {
			case x > 0:
				return 1
			case x < 0:
				return -1
			}
			return x
		}),
		// JavaScript rounds .5 up (Math.round(-2.5) is -2).
		"round": mathFn(func(x float64) float64 { return math.Floor(x + 0.5) }),
		"pow": builtinFn(func(args []any) (any, error) {
			a, _ := toNumber(argOr(args, 0))
			b, _ := toNumber(argOr(args, 1))
			return math.Pow(a, b), nil
		}),
		"PI": math.Pi,
	},
	"String": builtinFn(func(args []any) (any, error) {
		if len(args) == 0 {
			return "", nil
		}
		return jsString(args[0]), nil
	}),
	"Number": builtinFn(func(args []any) (any, error) {
		if len(args) == 0 {
			return float64(0), nil
		}
		n, ok := toNumber(args[0])
		if !ok {
			return math.NaN(), nil
		}
		return n, nil
	}),
	"Boolean": builtinFn(func(args []any) (any, error) {
		return len(args) > 0 && truthy(args[0]), nil
	}),
}

func argOr(args []any, i int) any {
	if i < len(args) {
		return args[i]
	}
	return nil
}

// ─── helpers ─────────────────────────────────────────────────────────────────

func isWS(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r'
}

func isDigit(c byte) bool {
	return c >= '0' && c <= '9'
}

func isIdentStart(c byte) bool {
	return c == '_' || c == '$' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c >= 0x80
}

func isIdentPart(c byte) bool {
	return isIdentStart(c) || isDigit(c)
}

func truthy(v any) bool {
	if v == nil {
		return false
	}
	switch t := v.(type) {
	case bool:
		return t
	case float64:
		return t != 0 && !math.IsNaN(t)
	case string:
		return t != ""
	}
	if n, ok := goNumber(v); ok {
		return n != 0 && !math.IsNaN(n)
	}
	return true
}

// goNumber reads the Go number types a scope may hold.
func goNumber(v any) (float64, bool) {
	switch t := v.(type) {
	case float64:
		return t, true
	case float32:
		return float64(t), true
	case int:
		return float64(t), true
	case int8:
		return float64(t), true
	case int16:
		return float64(t), true
	case int32:
		return float64(t), true
	case int64:
		return float64(t), true
	case uint:
		return float64(t), true
	case uint8:
		return float64(t), true
	case uint16:
		return float64(t), true
	case uint32:
		return float64(t), true
	case uint64:
		return float64(t), true
	}
	return 0, false
}

func toNumber(v any) (float64, bool) {
	if n, ok := goNumber(v); ok {
		return n, true
	}
	switch t := v.(type) {
	case bool:
		if t {
			return 1, true
		}
		return 0, true
	case string:
		s := strings.TrimSpace(t)
		if s == "" {
			return 0, true
		}
		n, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return 0, false
		}
		return n, true
	case nil:
		return 0, true
	}
	return 0, false
}

// jsString is JavaScript's String(v) for the values this evaluator produces. nil, which
// stands for both null and undefined here, gives "undefined".
func jsString(v any) string {
	if n, ok := goNumber(v); ok {
		return formatNumber(n)
	}
	switch t := v.(type) {
	case nil:
		return "undefined"
	case string:
		return t
	case bool:
		if t {
			return "true"
		}
		return "false"
	case []any:
		parts := make([]string, len(t))
		for i, e := range t {
			if e != nil {
				parts[i] = jsString(e)
			}
		}
		return strings.Join(parts, ",")
	case map[string]any:
		return "[object Object]"
	}
	return fmt.Sprintf("%v", v)
}

func formatNumber(n float64) string {
	switch {
	case math.IsNaN(n):
		return "NaN"
	case math.IsInf(n, 1):
		return "Infinity"
	case math.IsInf(n, -1):
		return "-Infinity"
	case n == 0:
		return "0"
	}
	if a := math.Abs(n); a >= 1e21 || a < 1e-6 {
		s := strconv.FormatFloat(n, 'e', -1, 64)
		// Go writes 1e-07 and 1e+21; JavaScript writes 1e-7 and 1e+21.
		if i := strings.IndexAny(s, "e"); i >= 0 {
			exp := s[i+1:]
			sign := exp[:1]
			digits := strings.TrimLeft(exp[1:], "0")
			if digits == "" {
				digits = "0"
			}
			s = s[:i+1] + sign + digits
		}
		return s
	}
	return strconv.FormatFloat(n, 'f', -1, 64)
}

func typeOf(v any) string {
	if _, ok := goNumber(v); ok {
		return "number"
	}
	switch v.(type) {
	case nil:
		return "undefined"
	case string:
		return "string"
	case bool:
		return "boolean"
	case *arrowFn, builtinFn:
		return "function"
	}
	if reflect.ValueOf(v).Kind() == reflect.Func {
		return "function"
	}
	return "object"
}

func addValues(a, b any) any {
	_, aStr := a.(string)
	_, bStr := b.(string)
	if aStr || bStr || isObject(a) || isObject(b) {
		return jsString(a) + jsString(b)
	}
	// In arithmetic nil counts as null (0), as it did before; in strings it reads "undefined".
	an, aOK := toNumber(a)
	bn, bOK := toNumber(b)
	if !aOK || !bOK {
		return math.NaN()
	}
	return an + bn
}

func isObject(v any) bool {
	switch v.(type) {
	case []any, map[string]any:
		return true
	}
	return false
}

func numOp(a, b any, fn func(float64, float64) float64) any {
	an, aOK := toNumber(a)
	bn, bOK := toNumber(b)
	if !aOK || !bOK {
		return math.NaN()
	}
	return fn(an, bn)
}

// strictEq is ===: same type and value (numbers of any Go type compare as numbers; objects
// and arrays by identity).
func strictEq(a, b any) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	an, aNum := goNumber(a)
	bn, bNum := goNumber(b)
	if aNum || bNum {
		return aNum && bNum && an == bn
	}
	switch x := a.(type) {
	case string:
		y, ok := b.(string)
		return ok && x == y
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case []any:
		y, ok := b.([]any)
		return ok && len(x) == len(y) && reflect.ValueOf(x).Pointer() == reflect.ValueOf(y).Pointer()
	case map[string]any:
		y, ok := b.(map[string]any)
		return ok && reflect.ValueOf(x).Pointer() == reflect.ValueOf(y).Pointer()
	}
	ra, rb := reflect.ValueOf(a), reflect.ValueOf(b)
	if ra.Type() != rb.Type() {
		return false
	}
	if ra.Type().Comparable() {
		return a == b
	}
	return false
}

// sameValueZero is includes() equality: === except that NaN equals NaN.
func sameValueZero(a, b any) bool {
	an, aNum := goNumber(a)
	bn, bNum := goNumber(b)
	if aNum && bNum && math.IsNaN(an) && math.IsNaN(bn) {
		return true
	}
	return strictEq(a, b)
}

// looseEq is ==: null and undefined equal each other only; otherwise numbers, strings and
// booleans compare after conversion to numbers when the types differ.
func looseEq(a, b any) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	if strictEq(a, b) {
		return true
	}
	if isObject(a) || isObject(b) {
		return false
	}
	_, aStr := a.(string)
	_, bStr := b.(string)
	if aStr && bStr {
		return false
	}
	an, aOK := toNumber(a)
	bn, bOK := toNumber(b)
	return aOK && bOK && an == bn
}

// compareOp compares for <, <=, >, >=: strings by code unit order when both are strings,
// numbers otherwise. ok is false when a comparison is undefined in JavaScript (NaN).
func compareOp(a, b any) (int, bool) {
	as, aStr := a.(string)
	bs, bStr := b.(string)
	if aStr && bStr {
		return strings.Compare(as, bs), true
	}
	an, aOK := toNumber(a)
	bn, bOK := toNumber(b)
	if !aOK || !bOK || math.IsNaN(an) || math.IsNaN(bn) {
		return 0, false
	}
	switch {
	case an < bn:
		return -1, true
	case an > bn:
		return 1, true
	}
	return 0, true
}

func memberAccess(obj any, name string) any {
	switch t := obj.(type) {
	case map[string]any:
		return t[name]
	case []any:
		if name == "length" {
			return float64(len(t))
		}
	case string:
		if name == "length" {
			return float64(len([]rune(t)))
		}
	}
	return nil
}

func indexAccess(obj any, key any) any {
	switch t := obj.(type) {
	case []any:
		if n, ok := toNumber(key); ok && n == math.Trunc(n) {
			idx := int(n)
			if idx >= 0 && idx < len(t) {
				return t[idx]
			}
		}
		if s, ok := key.(string); ok && s == "length" {
			return float64(len(t))
		}
	case map[string]any:
		return t[jsString(key)]
	case string:
		r := []rune(t)
		if n, ok := toNumber(key); ok && n == math.Trunc(n) {
			idx := int(n)
			if idx >= 0 && idx < len(r) {
				return string(r[idx])
			}
		}
	}
	return nil
}
