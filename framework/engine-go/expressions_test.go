package engine_test

import (
	"os"
	"regexp"
	"strings"
	"testing"

	engine "fusee"
	"fusee/evalexpr"
	"fusee/rustast"
)

// The Go engine renders the compiler's AST with the evalexpr interpreter. These are the
// expressions the client compiler fixed in 5ecc428 (ternaries, strings and template
// literals, class objects with shorthand, arrow functions, signal and row() calls),
// rendered from real compiler output (testdata/expressions-ast.json, compiled from:
//
//	<ul><li f-for="row in rows" :key="row().id"
//	        :class="{ active: isSelected(row().id), done: row.done }" :title="`#${row.id}`">
//	    {{ row().label.toUpperCase() }} {{ count() + 1 }} {{ user?.name ?? 'anon' }}</li></ul>
//	<p>{{ items.filter(x => x.done).map((x, i) => i + x.name).join() }}</p>
//
// ). PERFORMANCE_PLAN_2, correctness issue 4.
func TestRenderTemplateExpressionsFromCompilerAST(t *testing.T) {
	data, err := os.ReadFile("testdata/expressions-ast.json")
	if err != nil {
		t.Fatal(err)
	}
	root, err := rustast.ParseAST(data)
	if err != nil {
		t.Fatalf("ParseAST: %v", err)
	}
	selected := 2.0
	scope := evalexpr.Scope{
		"rows": []any{
			map[string]any{"id": 1.0, "label": "one", "done": true},
			map[string]any{"id": 2.0, "label": "two", "done": false},
		},
		// A Go function in the scope, called with a number from the template.
		"isSelected": func(id float64) bool { return id == selected },
		"count":      5, // a signal is its value on the server; an int is fine too
		"user":       nil,
		"items": []any{
			map[string]any{"name": "a", "done": true},
			map[string]any{"name": "b", "done": false},
			map[string]any{"name": "c", "done": true},
		},
	}
	got, err := engine.Render(root, scope)
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	// Hydration anchors are comments; drop them to read the text.
	text := regexp.MustCompile(`<!--.*?-->`).ReplaceAllString(got, "")
	for _, want := range []string{
		`class="done"`, `title="#1"`, `ONE 6 anon`,
		`class="active"`, `title="#2"`, `TWO 6 anon`,
		`0a,1c`,
	} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q in\n%s", want, text)
		}
	}
}
