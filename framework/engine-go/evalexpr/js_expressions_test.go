package evalexpr_test

import (
	"errors"
	"math"
	"reflect"
	"strings"
	"testing"

	"fusee/evalexpr"
)

// Template expressions as the client reads them (the cases fixed for the compiler in
// 5ecc428, and the rest of what templates commonly write). PERFORMANCE_PLAN_2,
// correctness issue 4.

func jsScope() evalexpr.Scope {
	return evalexpr.Scope{
		"on": true, "yes": "y", "no": "n", "name": "Ana", "flag": true, "off": false,
		"count": float64(5), "row": map[string]any{"id": float64(3), "label": "one"},
		"items": []any{
			map[string]any{"name": "a", "done": true},
			map[string]any{"name": "b", "done": false},
			map[string]any{"name": "c", "done": true},
		},
		"selected": float64(3), "n": 7, "user": nil, "x": "outer",
		"tags": []any{"a", "b"},
		"store": map[string]any{
			"total": func(a, b int) int { return a + b },
			"label": "store",
		},
		"isSelected": func(id float64) bool { return id == 3 },
		"fail":       func() (string, error) { return "", errors.New("boom") },
	}
}

func TestEvalLikeTheClient(t *testing.T) {
	cases := []struct {
		expr string
		want any
	}{
		// Ternaries, strings and template literals.
		{"on ? yes : no", "y"},
		{"!on ? yes : no", "n"},
		{"'a ? b : c'", "a ? b : c"},
		{`"it's " + name`, "it's Ana"},
		{"`n-${name}`", "n-Ana"},
		{"`${count + 1}/${items.length}`", "6/3"},
		{"`${ { a: flag }.a }`", "true"},
		{"`a\\`b`", "a`b"},
		{"'hello ' + user", "hello undefined"},
		// Objects, with shorthand and quoted keys.
		{"{ on: flag, off }", map[string]any{"on": true, "off": false}},
		{"{ 'is-on': on, active: selected == row.id }", map[string]any{"is-on": true, "active": true}},
		{"{ a: { b: 1 } }.a.b", 1.0},
		// Calls: signals are values, row() is the row, Go functions are called.
		{"count()", 5.0},
		{"count() + 1", 6.0},
		{"row().label", "one"},
		{"row().id == selected ? 'active' : ''", "active"},
		{"isSelected(row().id) ? 'active' : ''", "active"},
		{"isSelected(1)", false},
		{"store.total(2, n)", 9.0},
		{"store.label()", "store"},
		{"missing(1) ? 'a' : 'b'", "b"},
		// Arrow functions, with parameters kept local.
		{"items.filter(x => x.done).length", 2.0},
		{"items.filter(x => x.done).map((x, i) => i + x.name).join()", "0a,1c"},
		{"items.some(item => item.name == x)", false},
		{"items.find(i => !i.done).name", "b"},
		{"items.findIndex(i => i.name === 'c')", 2.0},
		{"items.every(i => i.name)", true},
		{"items.map(i => i.name).includes('b')", true},
		{"x", "outer"},
		// Optional chaining and ??.
		{"user?.name", nil},
		{"user?.name ?? 'anon'", "anon"},
		{"user?.profile.name.first", nil},
		{"user?.[0]", nil},
		{"user?.()", nil},
		{"row?.label", "one"},
		{"on ?.5 : 1", 0.5},
		// Numbers and operators.
		{"10-2", 8.0},
		{"2 - -1", 3.0},
		{"1e-3", 0.001},
		{".5 + .5", 1.0},
		{"n * 2", 14.0},
		{"-n", -7.0},
		{"+'4'", 4.0},
		{"7 % 3", 1.0},
		{"1 === '1'", false},
		{"1 == '1'", true},
		{"null == undefined", true},
		{"null == 0", false},
		{"n === 7", true},
		{"'b' > 'a'", true},
		{"typeof name", "string"},
		{"typeof missing === 'undefined'", true},
		// Methods and globals.
		{"name.toUpperCase()", "ANA"},
		{"name.length", 3.0},
		{"'a,b'.split(',').length", 2.0},
		{"' x '.trim()", "x"},
		{"name.slice(1)", "na"},
		{"String(n).padStart(3, '0')", "007"},
		{"(1.005).toFixed(1)", "1.0"},
		{"tags.join(' / ')", "a / b"},
		{"tags.concat(['c']).length", 3.0},
		{"Math.max(1, n)", 7.0},
		{"Math.round(-2.5)", -2.0},
		{"Number('4') + 1", 5.0},
		{"Boolean('')", false},
		{"[1, 2, 3][1]", 2.0},
	}
	for _, c := range cases {
		got, err := evalexpr.Eval(c.expr, jsScope())
		if err != nil {
			t.Errorf("%s: %v", c.expr, err)
			continue
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s = %#v, want %#v", c.expr, got, c.want)
		}
	}
}

func TestEvalSkipsWhatJavaScriptSkips(t *testing.T) {
	calls := 0
	scope := evalexpr.Scope{
		"hit": func() bool { calls++; return true },
		"on":  true,
	}
	for _, expr := range []string{
		"on || hit()",
		"!on && hit()",
		"on ? 1 : hit()",
		"!on ? hit() : 2",
		"'x' ?? hit()",
		"[1].filter(x => false).map(x => hit())",
	} {
		if _, err := evalexpr.Eval(expr, scope); err != nil {
			t.Fatalf("%s: %v", expr, err)
		}
	}
	if calls != 0 {
		t.Errorf("skipped side ran %d times", calls)
	}
	if v, _ := evalexpr.Eval("on && hit()", scope); v != true || calls != 1 {
		t.Errorf("taken side: got %v, %d calls", v, calls)
	}
}

func TestEvalReportsWhatItCannotRead(t *testing.T) {
	for _, c := range []struct{ expr, msg string }{
		{"a b", `unexpected "b"`},
		{"count() +", "end of expression"},
		{"'open", "unterminated string"},
		{"`open ${name}", "unterminated template literal"},
		{"{ a b }", "expected ':'"},
		{"(1 + 2", "expected ')'"},
		{"items.map(x => { return x })", "block body"},
		{"fail()", "boom"},
	} {
		_, err := evalexpr.Eval(c.expr, jsScope())
		if err == nil || !strings.Contains(err.Error(), c.msg) {
			t.Errorf("%s: got error %v, want one containing %q", c.expr, err, c.msg)
		}
	}
}

func TestEvalNaNStaysNaN(t *testing.T) {
	v, err := evalexpr.Eval("'a' * 2", evalexpr.Scope{})
	if err != nil {
		t.Fatal(err)
	}
	if n, ok := v.(float64); !ok || !math.IsNaN(n) {
		t.Errorf("got %#v, want NaN", v)
	}
	if b, _ := evalexpr.EvalBool("'a' * 2 > 1", evalexpr.Scope{}); b {
		t.Error("NaN > 1 should be false")
	}
}
