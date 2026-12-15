use crate::args;
use crate::ast::*;
use crate::errors::{CompileError, ErrorCode};
use crate::expr;
use once_cell::sync::Lazy;
use std::collections::{HashMap, HashSet};

const DEFAULT_RUNTIME: &str = "fusee/runtime/h.js";

pub struct GenerateOptions {
    pub source: String,
    pub runtime_path: Option<String>,
    pub templates: bool,
}

pub fn generate(root: &RootNode, options: GenerateOptions) -> Result<String, CompileError> {
    let mut gen = Generator::new(&options.source, options.runtime_path.as_deref());
    gen.templates_enabled = options.templates;
    gen.generate(root)
}

struct OrderedSet {
    items: Vec<String>,
    seen: HashSet<String>,
}

impl OrderedSet {
    fn new(initial: &[&str]) -> Self {
        let mut s = OrderedSet {
            items: Vec::new(),
            seen: HashSet::new(),
        };
        for i in initial {
            s.add(i);
        }
        s
    }
    fn add(&mut self, s: &str) {
        if self.seen.insert(s.to_string()) {
            self.items.push(s.to_string());
        }
    }
    fn join(&self, sep: &str) -> String {
        self.items.join(sep)
    }
}

struct Generator<'a> {
    source: &'a str,
    runtime_path: String,
    imports: OrderedSet,
    hoisted_lookup: HashMap<NodeId, String>,
    hoisted_order: Vec<(NodeId, String)>,
    local_scopes: Vec<HashSet<String>>,
    /// Loop items per f-for scope (parallel to `local_scopes`). hFor passes each item as an
    /// accessor, so references to it are emitted as calls; indexes stay plain values.
    item_scopes: Vec<HashSet<String>>,
    templates_enabled: bool,
    /// Module-scope `_template(...)` declarations, in creation order.
    template_decls: Vec<String>,
    /// > 0 while generating inside SVG/MathML: those subtrees always use h().
    no_template_depth: usize,
    /// Per enclosing f-for (parallel to `local_scopes`): its key expression compiled, and the
    /// loop's own variable names. A binding that compiles to exactly that key is read once.
    loop_keys: Vec<Option<(String, Vec<String>)>>,
    /// > 0 inside an f-once element: its values are read once, untracked (see `getter`).
    once_depth: usize,
}

impl<'a> Generator<'a> {
    fn new(source: &'a str, runtime_path: Option<&str>) -> Self {
        Generator {
            source,
            runtime_path: runtime_path.unwrap_or(DEFAULT_RUNTIME).to_string(),
            imports: OrderedSet::new(&["h", "hText", "createComponent", "_effect", "_batch"]),
            hoisted_lookup: HashMap::new(),
            hoisted_order: Vec::new(),
            local_scopes: Vec::new(),
            item_scopes: Vec::new(),
            templates_enabled: true,
            template_decls: Vec::new(),
            no_template_depth: 0,
            loop_keys: Vec::new(),
            once_depth: 0,
        }
    }

    /// A value getter for the runtime. Inside f-once the read is untracked, so the binding's
    /// first run reads no signal: it renders the value once and is not kept (see
    /// bindingEffect), and f-if conditions and f-for sources in it never change.
    fn getter(&mut self, body: &str) -> String {
        if self.once_depth > 0 {
            self.imports.add("_untrack");
            format!("() => _untrack(() => {})", body)
        } else {
            format!("() => {}", body)
        }
    }

    /// An f-once element: built with h() (never hoisted, so it reads this render's values and
    /// each render gets its own node), every value in it read once.
    fn gen_once(&mut self, node: &ElementNode) -> Result<String, CompileError> {
        self.once_depth += 1;
        self.no_template_depth += 1;
        let out = self.gen_element(node, false);
        self.no_template_depth -= 1;
        self.once_depth -= 1;
        out
    }

    fn generate(&mut self, root: &RootNode) -> Result<String, CompileError> {
        let mut id_to_node: HashMap<NodeId, &ElementNode> = HashMap::new();
        for c in &root.children {
            collect_element_refs(c, &mut id_to_node);
        }

        // A hoisted element is one DOM node shared by every render, so it can only appear in
        // one place at a time (a static subtree inside a loop showed up in the last row only).
        // With templates, static subtrees are part of the cloned HTML instead, one copy per
        // instance. f-once elements are never hoisted: they read the render's values.
        let hoisted: Vec<NodeId> = if self.templates_enabled { Vec::new() } else { root.hoisted.clone() };
        for (idx, id) in hoisted.iter().enumerate() {
            let name = format!("_s{}", idx);
            self.hoisted_lookup.insert(*id, name.clone());
            self.hoisted_order.push((*id, name));
        }
        
        let hoisted_order = self.hoisted_order.clone();
        let mut hoisted_decls = Vec::new();
        for (id, name) in &hoisted_order {
            if let Some(&node) = id_to_node.get(id) {
                let code = self.gen_element(node, true)?;
                hoisted_decls.push(format!("const {} = {}", name, code));
            }
        }

        let children = self.gen_children(&root.children)?;

        let import_list = self.imports.join(", ");
        let mut output = vec![format!("import {{ {} }} from '{}'", import_list, self.runtime_path), String::new(), ];
        if !self.template_decls.is_empty() {
            output.extend(self.template_decls.iter().cloned());
            output.push(String::new());
        }
        if !hoisted_decls.is_empty() {
            output.extend(hoisted_decls);
            output.push(String::new());
        }
        output.push("export function render(_ctx, _components) {".to_string());
        output.push("    return [".to_string());
        output.push(
            children
                .iter()
                .map(|l| format!("        {}", l))
                .collect::<Vec<_>>()
                .join(",\n"),
        );
        output.push("    ]".to_string());
        output.push("}".to_string());

        Ok(output.join("\n"))
    }

    fn gen_children(&mut self, children: &[Node]) -> Result<Vec<String>, CompileError> {
        let mut out = Vec::new();
        for child in children {
            if let Some(for_dir) = find_for_dir(child) {
                out.push(self.gen_for_node(child, for_dir)?);
            } else {
                out.push(self.gen_node(child, false)?);
            }
        }
        Ok(out)
    }

    fn gen_node(&mut self, node: &Node, in_hoist: bool) -> Result<String, CompileError> {
        if !in_hoist {
            if let Node::Element(e) = node {
                if let Some(name) = self.hoisted_lookup.get(&e.id) {
                    return Ok(name.clone());
                }
            }
        }

        match node {
            Node::Text(t) => Ok(self.gen_text(t)),
            Node::Interpolation(i) => Ok(self.gen_interpolation(i)),
            Node::Element(e) if has_once(e) => self.gen_once(e),
            Node::Element(e) => {
                if !in_hoist && self.templates_enabled && self.no_template_depth == 0 && template_root_ok(e) {
                    self.gen_template(e)
                } else {
                    self.gen_element(e, false)
                }
            }
            Node::Component(c) => self.gen_component(c),
            Node::SlotOutlet(s) => self.gen_slot_outlet(s),
            Node::If(i) => self.gen_if(i),
            other => Err(CompileError::new(
                ErrorCode::UnknownNodeType,
                other.loc().clone(),
                self.source,
                args!(node_type_name(other)),
            )),
        }
    }

    fn gen_text(&self, node: &TextNode) -> String {
        format!("hText({})", json_string(&node.content))
    }

    fn gen_interpolation(&mut self, node: &InterpolationNode) -> String {
        self.imports.add("_effect");
        let expr = &node.expression.content;
        if node.expression.is_static {
            format!("hText(String({}))", expr)
        } else if let Some(key_js) = self.loop_key_read(expr) {
            format!("hText(String({}))", key_js)
        } else {
            let body = format!("String({})", self.wrap_expr(expr));
            format!("hText({})", self.getter(&body))
        }
    }

    fn gen_element(&mut self, node: &ElementNode, in_hoist: bool) -> Result<String, CompileError> {
        if let Some(children) = strip_leading_newline(node) {
            let mut copy = node.clone();
            copy.children = children;
            return self.gen_element_inner(&copy, in_hoist);
        }
        self.gen_element_inner(node, in_hoist)
    }

    fn gen_element_inner(&mut self, node: &ElementNode, in_hoist: bool) -> Result<String, CompileError> {
        let tag = json_string(&node.tag);
        let props = self.gen_props(&node.props)?;
        // SVG and MathML need their namespace, which only the HTML parser would give them, so
        // nothing inside them is ever built from a template.
        let foreign = is_foreign_root(&node.tag);
        if foreign {
            self.no_template_depth += 1;
        }
        let children = self.gen_children_array(&node.children, in_hoist);
        if foreign {
            self.no_template_depth -= 1;
        }
        let children = children?;
        let mut args = vec![tag, props, children];
        if node.is_static {
            args.push("true".to_string());
        }
        Ok(format!("h({})", args.join(", ")))
    }

    // --- Template cloning ---------------------------------------------------------------
    // An element subtree is written once as HTML, parsed into a <template> on first use and
    // cloned per instance. Static attributes and text live in the HTML. Dynamic spots are
    // reached through firstChild/nextSibling paths worked out here, and bound with the same
    // runtime code h() uses (_applyProps / hText semantics), so behaviour does not change.
    // f-if, f-for, components, slots and anything the HTML parser would rearrange become
    // `<!>` markers that the runtime replaces with the node built the usual way.

    fn gen_template(&mut self, node: &ElementNode) -> Result<String, CompileError> {
        let mut ancestors: Vec<String> = Vec::new();
        let part = self.build_template_part(node, &mut ancestors)?;

        let mut html = String::new();
        let mut uses_custom = false;
        part.write_html(&mut html, &mut uses_custom);

        let tmpl_name = format!("_tmpl${}", self.template_decls.len());
        self.imports.add("_template");
        self.template_decls.push(format!(
            "const {} = _template({}{})",
            tmpl_name,
            json_string(&html),
            if uses_custom { ", true" } else { "" }
        ));

        if !part.has_ops() {
            return Ok(format!("{{ node: {}(), effects: [] }}", tmpl_name));
        }

        // Every node the operations need is looked up first, before any operation changes the
        // tree (markers are replaced, f-for rows are inserted).
        let mut decls = vec![format!("const _$r = {}()", tmpl_name)];
        let mut ops = Vec::new();
        let mut counter = 0usize;
        part.emit("_$r", &mut decls, &mut ops, &mut counter);

        let mut out = String::from("(() => {\n");
        for d in &decls {
            out.push_str(&format!("        {}\n", d));
        }
        // An operation makes at most one effect (EFFECT_SLOT) or pushes any number (_$fx:
        // _bind, _insert). With only the first kind the effects are collected into one array
        // literal of the exact size, instead of an array that grows by push (V8 reserves 17
        // slots on the first push, for the two or three a row usually has).
        if ops.iter().any(|o| o.contains("_$fx")) {
            out.push_str("        const _$fx = []\n");
            for o in &ops {
                out.push_str(&format!("        {}\n", o.replace(EFFECT_SLOT, "_$fx")));
            }
            out.push_str("        return { node: _$r, effects: _$fx }\n    })()");
        } else {
            let mut names = Vec::new();
            for o in &ops {
                if o.contains(EFFECT_SLOT) {
                    let name = format!("_$e{}", names.len() + 1);
                    out.push_str(&format!("        const {} = {}\n", name, o.replace(EFFECT_SLOT, "null")));
                    names.push(name);
                } else {
                    out.push_str(&format!("        {}\n", o));
                }
            }
            out.push_str(&format!("        return {{ node: _$r, effects: [{}] }}\n    }})()", names.join(", ")));
        }
        Ok(out)
    }

    fn build_template_part(&mut self, node: &ElementNode, ancestors: &mut Vec<String>) -> Result<TPart, CompileError> {
        let tag = node.tag.to_ascii_lowercase();
        let mut static_attrs = String::new();
        let mut ops: Vec<String> = Vec::new();

        // Custom elements, repeated names, or a static attribute also set dynamically: every
        // prop goes through _applyProps in source order, exactly as h() would apply them.
        let bind_all = is_custom_element(node) || has_name_overlap(&node.props);

        let mut pending: Vec<String> = Vec::new();
        let flush = |pending: &mut Vec<String>, ops: &mut Vec<String>| {
            if !pending.is_empty() {
                ops.push(format!("_bind(\u{0}, {{ {} }}, _$fx)", pending.join(", ")));
                pending.clear();
            }
        };

        // Children first: h() evaluates its children before applying the element's props.
        ancestors.push(tag.clone());
        let mut children = Vec::new();
        let only_child_interp = node.children.len() == 1 && matches!(node.children[0], Node::Interpolation(_));
        let text_unsafe = TEXT_UNSAFE_PARENTS.contains(tag.as_str());
        for child in &node.children {
            let part = self.build_child_part(child, &tag, ancestors, only_child_interp && !text_unsafe, text_unsafe)?;
            children.push(part);
        }
        ancestors.pop();

        for prop in &node.props {
            if is_key_prop(prop) {
                continue;
            }
            match prop {
                Prop::Attribute(a) if !bind_all => {
                    static_attrs.push(' ');
                    static_attrs.push_str(&a.name);
                    if let Some(v) = &a.value {
                        static_attrs.push_str("=\"");
                        static_attrs.push_str(&escape_html_attr(v));
                        static_attrs.push('"');
                    }
                }
                Prop::Attribute(a) => pending.push(self.gen_attr_entry(a)),
                Prop::Binding(b) if !bind_all && !b.name.starts_with("f-") && self.loop_key_read(&b.expression.content).is_some() => {
                    // Reads exactly the loop key: applied once, no effect.
                    pending.push(self.gen_binding_entry(b));
                }
                Prop::Binding(b) if !bind_all && !b.name.starts_with("f-") => {
                    flush(&mut pending, &mut ops);
                    let key = if b.is_prop { format!("prop:{}", b.name) } else { b.name.clone() };
                    let expr = self.wrap_expr(&b.expression.content);
                    self.imports.add("_attr");
                    ops.push(format!("_attr(\u{0}, {}, () => {}, {})", json_string(&key), expr, EFFECT_SLOT));
                }
                Prop::Binding(b) => pending.push(self.gen_binding_entry(b)),
                Prop::Event(e) => pending.push(self.gen_event_entry(e)),
                Prop::Directive(d) => {
                    let mut entries = Vec::new();
                    self.gen_directive_entries(d, &mut entries)?;
                    pending.extend(entries);
                }
            }
        }
        flush(&mut pending, &mut ops);
        if ops.iter().any(|o| o.starts_with("_bind(")) {
            self.imports.add("_bind");
        }


        Ok(TPart::Element {
            tag,
            attrs: static_attrs,
            children,
            ops,
            custom: is_custom_element(node),
        })
    }

    fn build_child_part(
        &mut self,
        child: &Node,
        parent_tag: &str,
        ancestors: &mut Vec<String>,
        single_interp_slot: bool,
        text_unsafe: bool,
    ) -> Result<TPart, CompileError> {
        match child {
            Node::Text(t) => {
                if text_unsafe {
                    // Text directly in a table part would be moved out of the table by the parser.
                    self.imports.add("_text");
                    Ok(TPart::Marker(vec![format!("_text(\u{0}, {}, null)", json_string(&t.content))]))
                } else {
                    Ok(TPart::Text(t.content.clone()))
                }
            }
            Node::Interpolation(i) => {
                self.imports.add("_text");
                // A plain value makes no effect; a getter makes one.
                let (value, effects) = if i.expression.is_static {
                    (format!("String({})", i.expression.content), "null")
                } else if let Some(key_js) = self.loop_key_read(&i.expression.content) {
                    (format!("String({})", key_js), "null")
                } else {
                    (format!("() => String({})", self.wrap_expr(&i.expression.content)), EFFECT_SLOT)
                };
                let op = format!("_text(\u{0}, {}, {})", value, effects);
                if single_interp_slot {
                    Ok(TPart::TextSlot(vec![op]))
                } else {
                    Ok(TPart::Marker(vec![op]))
                }
            }
            Node::Element(e) => {
                if let Some(name) = self.hoisted_lookup.get(&e.id).cloned() {
                    return Ok(self.marker_insert(name));
                }
                if let Some(for_dir) = find_for_dir(child) {
                    let js = self.gen_for_node(child, for_dir)?;
                    return Ok(self.marker_insert(js));
                }
                if has_once(e) {
                    let js = self.gen_once(e)?;
                    return Ok(self.marker_insert(js));
                }
                if template_child_ok(e, parent_tag, ancestors) {
                    return self.build_template_part(e, ancestors);
                }
                // Built with h() (its own children may still use templates).
                let js = self.gen_element(e, false)?;
                Ok(self.marker_insert(js))
            }
            other => {
                let js = self.gen_node(other, false)?;
                Ok(self.marker_insert(js))
            }
        }
    }

    fn marker_insert(&mut self, fnode_js: String) -> TPart {
        self.imports.add("_insert");
        TPart::Marker(vec![format!("_insert(\u{0}, {}, _$fx)", fnode_js)])
    }

    fn gen_component(&mut self, node: &ComponentNode) -> Result<String, CompileError> {
        self.imports.add("createComponent");
        let name = json_string(&node.name);
        let props = self.gen_component_props(&node.props)?;
        let slots = self.gen_slots(&node.slots)?;
        Ok(format!(
            "createComponent({}, _components[{}], {}, {})",
            name, name, props, slots
        ))
    }

    fn gen_slot_outlet(&mut self, node: &SlotOutletNode) -> Result<String, CompileError> {
        self.imports.add("hSlot");
        let name = json_string(&node.slot_name);
        let fallback = self.gen_children_array(&node.fallback, false)?;
        Ok(format!("hSlot(_ctx._slots, {}, {})", name, fallback))
    }

    fn gen_if(&mut self, node: &IfNode) -> Result<String, CompileError> {
        self.imports.add("hIf");
        let mut branches = Vec::new();
        for branch in &node.branches {
            // f-if on an f-once element is read once too, as in string templates.
            let once = matches!(branch.node.as_ref(), Node::Element(e) if has_once(e));
            let cond = match &branch.condition {
                Some(c) => {
                    let body = self.wrap_expr(&c.content);
                    if once { self.once_depth += 1; }
                    let g = self.getter(&body);
                    if once { self.once_depth -= 1; }
                    g
                }
                None => "() => true".to_string(),
            };
            let node_str = self.gen_node(&branch.node, false)?;
            branches.push(format!("[{}, () => [{}]]", cond, node_str));
        }
        Ok(format!("hIf([\n        {}\n    ])", branches.join(",\n        ")))
    }

    fn gen_props(&mut self, props: &[Prop]) -> Result<String, CompileError> {
        if props.is_empty() {
            return Ok("{}".to_string());
        }
        let mut entries = Vec::new();
        for prop in props {
            if is_key_prop(prop) {
                continue;
            }
            match prop {
                Prop::Attribute(a) => entries.push(self.gen_attr_entry(a)),
                Prop::Binding(b) => entries.push(self.gen_binding_entry(b)),
                Prop::Event(e) => entries.push(self.gen_event_entry(e)),
                Prop::Directive(d) => self.gen_directive_entries(d, &mut entries)?,
            }
        }
        Ok(format!("{{\n        {}\n    }}", entries.join(",\n        ")))
    }

    fn gen_attr_entry(&self, prop: &AttributeNode) -> String {
        let value = match &prop.value {
            Some(v) => json_string(v),
            None => "true".to_string(),
        };
        format!("{}: {}", json_string(&prop.name), value)
    }

    fn gen_binding_entry(&mut self, prop: &BindingNode) -> String {
        if let Some(key_js) = self.loop_key_read(&prop.expression.content) {
            // Same row, same key: a plain value, applied once.
            let name = if prop.is_prop { format!("prop:{}", prop.name) } else { prop.name.clone() };
            return format!("{}: {}", json_string(&name), key_js);
        }
        let expr = self.wrap_expr(&prop.expression.content);
        let value = self.getter(&expr);
        if prop.is_prop {
            format!("{}: {}", json_string(&format!("prop:{}", prop.name)), value)
        } else {
            format!("{}: {}", json_string(&prop.name), value)
        }
    }

    fn gen_event_entry(&mut self, prop: &EventNode) -> String {
        let key = json_string(&format!("@{}", prop.name));
        let handler_js = self.gen_handler_expr(&prop.expression.content);
        let mods = json_array(&prop.modifiers);
        format!("{}: {{ handler: {}, modifiers: {} }}", key, handler_js, mods)
    }

    fn gen_handler_expr(&self, src: &str) -> String {
        let t = src.trim();
        if is_simple_identifier(t) && !self.is_local(t) && !expr::JS_GLOBALS.contains(t) {
            return format!("_ctx.{}", t);
        }
        // `() => pick(row.id)`: already a function.
        if expr::is_function_expression(t) {
            return self.rewrite_expr(t, &[]);
        }
        // `store.save`: called with the event, like a plain name.
        if is_dotted_identifier_path(t) {
            return format!("($event) => {{ {}($event) }}", self.rewrite_expr(t, &[]));
        }
        format!("($event) => {{ {} }}", self.rewrite_expr(t, &["$event"]))
    }

    fn gen_directive_entries(&mut self, dir: &DirectiveNode, entries: &mut Vec<String>, ) -> Result<(), CompileError> {
        match dir.name.as_str() {
            "if" | "else-if" | "else" | "for" => {}
            "show" => {
                let expr = self.wrap_expr(&dir.expression.as_ref().unwrap().content);
                entries.push(format!("'f-show': {}", self.getter(&expr)));
            }
            "model" => {
                let expr = dir.expression.as_ref().unwrap().content.clone();
                entries.push(format!("'f-model': () => _ctx.{}", expr));
                entries.push(format!(
                    "'@input': {{ handler: ($e) => {{ _ctx.{}($e.target.value) }}, modifiers: [] }}",
                    expr
                ));
            }
            "html" => {
                let expr = self.wrap_expr(&dir.expression.as_ref().unwrap().content);
                entries.push(format!("'f-html': {}", self.getter(&expr)));
            }
            "ref" => {
                let name = dir.expression.as_ref().unwrap().content.trim().to_string();
                entries.push(format!("'f-ref': {}", json_string(&name)));
            }
            "once" => {
                entries.push("'f-once': true".to_string());
            }
            other => {
                let value = match &dir.expression {
                    Some(e) => {
                        let expr = self.wrap_expr(&e.content);
                        self.getter(&expr)
                    }
                    None => "true".to_string(),
                };
                entries.push(format!("{}: {}", json_string(&format!("f-{}", other)), value));
            }
        }
        Ok(())
    }

    fn gen_component_props(&mut self, props: &[Prop]) -> Result<String, CompileError> {
        if props.is_empty() {
            return Ok("{}".to_string());
        }
        let mut entries = Vec::new();
        for prop in props {
            match prop {
                Prop::Attribute(a) => {
                    let value = match &a.value {
                        Some(v) => json_string(v),
                        None => "true".to_string(),
                    };
                    entries.push(format!("{}: {}", json_string(&a.name), value));
                }
                Prop::Binding(b) => {
                    let expr = self.wrap_expr(&b.expression.content);
                    entries.push(format!("{}: {}", json_string(&b.name), self.getter(&expr)));
                }
                Prop::Event(e) => {
                    let handler_js = self.gen_handler_expr(&e.expression.content);
                    entries.push(format!("{}: {}", json_string(&format!("on:{}", e.name)), handler_js));
                }
                Prop::Directive(_) => {}
            }
        }
        Ok(format!("{{ {} }}", entries.join(", ")))
    }

    fn gen_slots(&mut self, slots: &[(String, Vec<Node>)]) -> Result<String, CompileError> {
        if slots.is_empty() {
            return Ok("{}".to_string());
        }
        let mut entries = Vec::new();
        for (name, children) in slots {
            let children_js = self.gen_children_array(children, false)?;
            entries.push(format!("{}: () => {}", json_string(name), children_js));
        }
        Ok(format!("{{ {} }}", entries.join(", ")))
    }

    fn gen_children_array(&mut self, children: &[Node], in_hoist: bool) -> Result<String, CompileError> {
        if children.is_empty() {
            return Ok("[]".to_string());
        }
        let mut expanded = Vec::new();
        for child in children {
            if let Some(for_dir) = find_for_dir(child) {
                expanded.push(self.gen_for_node(child, for_dir)?);
            } else {
                expanded.push(self.gen_node(child, in_hoist)?);
            }
        }
        if expanded.len() == 1 {
            Ok(format!("[{}]", expanded[0]))
        } else {
            Ok(format!("[\n        {}\n    ]", expanded.join(",\n        ")))
        }
    }

    fn gen_for_node(&mut self, node: &Node, for_dir: &DirectiveNode) -> Result<String, CompileError> {
        let for_arg = for_dir.arg.as_ref().expect("f-for must have parsed arg");
        let item = for_arg.item.clone();
        let index = for_arg.index.clone();
        let source_js = self.wrap_expr(&for_arg.source);
        // f-for on an f-once element: the list is read once too, as in string templates.
        let once = matches!(node, Node::Element(e) if has_once(e));
        if once { self.once_depth += 1; }
        let source_js = self.getter(&source_js);
        if once { self.once_depth -= 1; }

        let props = node.props().cloned().unwrap_or_default();
        // `f-virtual="<row height>"` renders only the rows in view (hVirtualFor). Its value is
        // read in the component's scope, not the row's.
        let virtual_height = props
            .iter()
            .find_map(|p| p.as_directive().filter(|d| d.name == "virtual"))
            .map(|d| d.expression.as_ref().map(|e| e.content.clone()).unwrap_or_default());
        let virtual_height_js = virtual_height.map(|h| {
            if h.trim().is_empty() { "0".to_string() } else { self.wrap_expr(&h) }
        });
        self.imports.add(if virtual_height_js.is_some() { "hVirtualFor" } else { "hFor" });
        let inner_props: Vec<Prop> = props
            .into_iter()
            .filter(|p| !matches!(p, Prop::Directive(d) if d.name == "for" || d.name == "virtual"))
            .collect();

        let key_binding = inner_props
            .iter()
            .find_map(|p| p.as_binding().filter(|b| b.name == "key"));
        let key_expr = key_binding
            .map(|b| b.expression.content.clone())
            .unwrap_or_else(|| "undefined".to_string());

        let plain_items = key_expr.trim() == item && !calls_name(self.node_source(node), &item);
        // A key that is a property path of the item (`row.id`, or `row` when the row calls
        // `row()`) is passed as a function of the plain item: no accessor per key, and the
        // runtime reuses the key of an item it has seen (hFor's plainKey).
        let plain_key = !plain_items && key_binding.is_some() && {
            let k = key_expr.trim();
            is_dotted_identifier_path(k) && k.split('.').next() == Some(item.as_str())
        };

        let mut scope = HashSet::new();
        scope.insert(item.clone());
        if let Some(idx) = &index {
            scope.insert(idx.clone());
        }
        self.local_scopes.push(scope);
        self.item_scopes.push(if plain_items { HashSet::new() } else { HashSet::from([item.clone()]) });

        let mut loop_names = vec![item.clone()];
        if let Some(idx) = &index {
            loop_names.push(idx.clone());
        }
        let key_js_for_reads = key_binding.map(|b| self.wrap_expr(&b.expression.content));
        self.loop_keys.push(key_js_for_reads.map(|js| (js, loop_names)));

        let inner_node = with_props(node.clone(), inner_props);
        let item_param = match &index {
            Some(idx) => format!("{}, {}", item, idx),
            None => item.clone(),
        };
        let item_param_str = format!("({})", item_param);
        let inner_js = self.gen_node(&inner_node, false);
        let key_js = if plain_key { key_expr.trim().to_string() } else { self.wrap_expr(&key_expr) };

        self.local_scopes.pop();
        self.item_scopes.pop();
        self.loop_keys.pop();
        let inner_js = inner_js?;

        if let Some(height_js) = virtual_height_js {
            return Ok(format!(
                "hVirtualFor(\n        {},\n        {} => {},\n        {} => {},\n        {{ plainItems: {}, plainKey: {}, itemHeight: () => ({}) }}\n    )",
                source_js,
                item_param_str,
                inner_js,
                item_param_str,
                key_js,
                plain_items,
                plain_items || plain_key,
                height_js
            ));
        }

        Ok(format!(
            "hFor(\n        {},\n        {} => {},\n        {} => {}{}\n    )",
            source_js,
            item_param_str,
            inner_js,
            item_param_str,
            key_js,
            if plain_items {
                ",\n        true"
            } else if plain_key {
                ",\n        false,\n        true"
            } else {
                ""
            }
        ))
    }

    /// Source text of a node, for checks on what the user wrote.
    fn node_source(&self, node: &Node) -> &str {
        let loc = node.loc();
        self.source.get(loc.start.offset..loc.end.offset).unwrap_or("")
    }

    /// When `expr` compiles to exactly the key of an enclosing f-for, returns that compiled
    /// key: within one row the key never changes, so the value can be read once. A key whose
    /// loop variables are shadowed by an inner loop is skipped.
    fn loop_key_read(&mut self, expr: &str) -> Option<String> {
        if self.loop_keys.iter().all(|k| k.is_none()) {
            return None;
        }
        let compiled = self.wrap_expr(expr);
        for (depth, entry) in self.loop_keys.iter().enumerate() {
            let Some((key_js, names)) = entry else { continue };
            if *key_js != compiled {
                continue;
            }
            let shadowed = self.local_scopes[depth + 1..]
                .iter()
                .any(|inner| names.iter().any(|n| inner.contains(n)));
            if !shadowed {
                return Some(compiled);
            }
        }
        None
    }

    fn is_local(&self, id: &str) -> bool {
        self.local_scopes.iter().any(|s| s.contains(id))
    }

    /// Whether `id` resolves to an f-for item (an accessor), looking at the innermost scope
    /// that binds the name, so an inner index shadowing an outer item stays a plain value.
    fn is_item_accessor(&self, id: &str) -> bool {
        self.local_scopes
            .iter()
            .zip(self.item_scopes.iter())
            .rev()
            .find(|(locals, _)| locals.contains(id))
            .map_or(false, |(_, items)| items.contains(id))
    }

    fn wrap_expr(&mut self, expr: &str) -> String {
        let trimmed = expr.trim();
        if is_dotted_identifier_path(trimmed) {
            let id = trimmed.to_string();
            let root_var = id.split('.').next().unwrap_or("");
            if self.is_item_accessor(root_var) {
                return format!("{}(){}", root_var, &id[root_var.len()..]);
            }
            if self.is_local(root_var) || expr::JS_GLOBALS.contains(root_var) {
                return id;
            }
            return format!(
                "(typeof _ctx.{} === 'function' && _ctx.{}.isSignal ? _ctx.{}() : _ctx.{})",
                id, id, id, id
            );
        }
        let out = self.rewrite_expr(expr, &[]);
        // `{ on: flag }` after `() =>` would be a block: keep it an object.
        if out.trim_start().starts_with('{') {
            format!("({})", out)
        } else {
            out
        }
    }

    fn rewrite_expr(&self, src: &str, extra: &[&str]) -> String {
        let is_local = |id: &str| self.is_local(id);
        let is_item = |id: &str| self.is_item_accessor(id);
        expr::rewrite(src, &expr::Names { is_local: &is_local, is_item: &is_item, ssr: false, extra, globals: &[] })
    }
}

fn node_type_name(node: &Node) -> &'static str {
    match node {
        Node::Root(_) => "Root",
        Node::Element(_) => "Element",
        Node::Component(_) => "Component",
        Node::Text(_) => "Text",
        Node::Interpolation(_) => "Interpolation",
        Node::SlotOutlet(_) => "SlotOutlet",
        Node::SlotContent(_) => "SlotContent",
        Node::If(_) => "If",
    }
}

fn find_for_dir(node: &Node) -> Option<&DirectiveNode> {
    node.props()?
        .iter()
        .find_map(|p| p.as_directive().filter(|d| d.name == "for"))
}

fn with_props(node: Node, props: Vec<Prop>) -> Node {
    match node {
        Node::Element(mut e) => {
            e.props = props;
            Node::Element(e)
        }
        Node::Component(mut c) => {
            c.props = props;
            Node::Component(c)
        }
        other => other,
    }
}

fn collect_element_refs<'a>(node: &'a Node, out: &mut HashMap<NodeId, &'a ElementNode>) {
    match node {
        Node::Element(e) => {
            out.insert(e.id, e);
            for c in &e.children {
                collect_element_refs(c, out);
            }
        }
        Node::Component(c) => {
            for (_, children) in &c.slots {
                for child in children {
                    collect_element_refs(child, out);
                }
            }
        }
        Node::If(i) => {
            for b in &i.branches {
                collect_element_refs(&b.node, out);
            }
        }
        _ => {}
    }
}

/// One node of a template being built: its HTML and the operations bound to it.
/// Stands for the effects argument of an operation that makes at most one effect (_text,
/// _attr). gen_template() turns it into `_$fx`, or into `null` with the operation's result
/// collected into the row's effects array literal.
const EFFECT_SLOT: &str = "\u{1}";

enum TPart {
    Element {
        tag: String,
        attrs: String,
        children: Vec<TPart>,
        ops: Vec<String>,
        custom: bool,
    },
    /// Static text, written into the HTML.
    Text(String),
    /// A placeholder text node (an element's only child is one interpolation).
    TextSlot(Vec<String>),
    /// A `<!>` comment replaced at runtime.
    Marker(Vec<String>),
}

impl TPart {
    fn has_ops(&self) -> bool {
        match self {
            TPart::Element { children, ops, .. } => !ops.is_empty() || children.iter().any(|c| c.has_ops()),
            TPart::Text(_) => false,
            TPart::TextSlot(ops) | TPart::Marker(ops) => !ops.is_empty(),
        }
    }

    fn write_html(&self, out: &mut String, uses_custom: &mut bool) {
        match self {
            TPart::Element { tag, attrs, children, custom, .. } => {
                if *custom {
                    *uses_custom = true;
                }
                out.push('<');
                out.push_str(tag);
                out.push_str(attrs);
                out.push('>');
                if VOID_ELEMENTS.contains(tag.as_str()) {
                    return;
                }
                // A newline right after <pre>, <listing> or <textarea> is dropped by the parser
                // here, as in SSR output and string templates (see strip_leading_newline).
                for c in children {
                    c.write_html(out, uses_custom);
                }
                out.push_str("</");
                out.push_str(tag);
                out.push('>');
            }
            TPart::Text(t) => out.push_str(&escape_html_text(t)),
            TPart::TextSlot(_) => out.push(' '),
            TPart::Marker(_) => out.push_str("<!>"),
        }
    }

    /// Declares a variable for every node needed to reach a node with operations, in
    /// document order, and collects operations children-first (the order h() runs them).
    fn emit(&self, var: &str, decls: &mut Vec<String>, ops: &mut Vec<String>, counter: &mut usize) {
        match self {
            TPart::Element { children, ops: own, .. } => {
                // Last child that has operations: siblings after it are never visited.
                let last = children.iter().rposition(|c| c.has_ops());
                if let Some(last) = last {
                    let mut prev = String::new();
                    for (i, child) in children.iter().enumerate().take(last + 1) {
                        *counter += 1;
                        let name = format!("_$n{}", counter);
                        let access = if i == 0 { format!("{}.firstChild", var) } else { format!("{}.nextSibling", prev) };
                        decls.push(format!("const {} = {}", name, access));
                        child.emit(&name, decls, ops, counter);
                        prev = name;
                    }
                }
                for o in own {
                    ops.push(o.replace('\u{0}', var));
                }
            }
            TPart::Text(_) => {}
            TPart::TextSlot(own) | TPart::Marker(own) => {
                for o in own {
                    ops.push(o.replace('\u{0}', var));
                }
            }
        }
    }
}

static VOID_ELEMENTS: Lazy<HashSet<&'static str>> = Lazy::new(|| {
    ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]
        .into_iter()
        .collect()
});

/// Parents in which the HTML parser moves text out (foster parenting) or drops it.
static TEXT_UNSAFE_PARENTS: Lazy<HashSet<&'static str>> = Lazy::new(|| {
    ["table", "thead", "tbody", "tfoot", "tr", "colgroup", "select", "optgroup"].into_iter().collect()
});

/// Elements whose start tag closes an open <p>.
static CLOSES_P: Lazy<HashSet<&'static str>> = Lazy::new(|| {
    [
        "address", "article", "aside", "blockquote", "center", "details", "dialog", "dir", "div", "dl",
        "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header",
        "hgroup", "hr", "main", "menu", "nav", "ol", "p", "pre", "listing", "section", "summary", "table",
        "ul", "li", "dd", "dt", "plaintext", "xmp", "search",
    ]
    .into_iter()
    .collect()
});

/// Elements that stop the parser's search for an open element "in scope".
static SCOPE_BOUNDARIES: Lazy<HashSet<&'static str>> = Lazy::new(|| {
    ["applet", "caption", "html", "table", "td", "th", "marquee", "object", "template", "button"]
        .into_iter()
        .collect()
});

/// Elements that stop the search for an open <li>/<dd>/<dt> (the spec's "special" elements,
/// minus address, div and p).
static LIST_BOUNDARIES: Lazy<HashSet<&'static str>> = Lazy::new(|| {
    [
        "applet", "article", "aside", "blockquote", "body", "button", "caption", "center", "details",
        "dialog", "dir", "dl", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3",
        "h4", "h5", "h6", "header", "hgroup", "html", "main", "marquee", "menu", "nav", "object", "ol",
        "section", "select", "summary", "table", "tbody", "td", "template", "tfoot", "th", "thead", "tr",
        "ul", "search",
    ]
    .into_iter()
    .collect()
});

/// `key` on an element only identifies f-for rows; it is never rendered (as in Vue).
fn is_key_prop(prop: &Prop) -> bool {
    match prop {
        Prop::Attribute(a) => a.name == "key",
        Prop::Binding(b) => b.name == "key" && !b.is_prop,
        _ => false,
    }
}

/// Whether `source` calls `name(...)` anywhere (a loop body using the accessor form).
fn calls_name(source: &str, name: &str) -> bool {
    let bytes = source.as_bytes();
    let mut from = 0;
    while let Some(pos) = source[from..].find(name) {
        let start = from + pos;
        let end = start + name.len();
        let before_ok = start == 0 || {
            let c = bytes[start - 1] as char;
            !(c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '.')
        };
        let rest = source[end..].trim_start();
        if before_ok && rest.starts_with('(') {
            let after_ok = end >= bytes.len() || {
                let c = bytes[end] as char;
                !(c.is_ascii_alphanumeric() || c == '_' || c == '$')
            };
            if after_ok {
                return true;
            }
        }
        from = end;
    }
    false
}

/// The HTML parser drops one newline right after the start tag of <pre>, <listing> and
/// <textarea>, so SSR output and string templates never show it. h() builds text nodes
/// directly, so for the same result the compiled client drops it from the source: returns the
/// children without it, or None when there is none to drop.
fn strip_leading_newline(node: &ElementNode) -> Option<Vec<Node>> {
    if !matches!(node.tag.to_ascii_lowercase().as_str(), "pre" | "listing" | "textarea") {
        return None;
    }
    let Some(Node::Text(first)) = node.children.first() else { return None };
    let rest = first
        .content
        .strip_prefix("\r\n")
        .or_else(|| first.content.strip_prefix('\n'))?;
    let mut children = node.children.clone();
    if rest.is_empty() {
        children.remove(0);
    } else if let Node::Text(t) = &mut children[0] {
        t.content = rest.to_string();
    }
    Some(children)
}

fn has_once(node: &ElementNode) -> bool {
    node.props.iter().any(|p| matches!(p, Prop::Directive(d) if d.name == "once"))
}

fn is_foreign_root(tag: &str) -> bool {
    matches!(tag.to_ascii_lowercase().as_str(), "svg" | "math")
}

fn is_custom_element(node: &ElementNode) -> bool {
    node.tag.contains('-')
        || node.props.iter().any(|p| matches!(p, Prop::Attribute(a) if a.name.eq_ignore_ascii_case("is")))
}

/// Whether a prop name is set twice, or both statically and dynamically (class/style included).
fn has_name_overlap(props: &[Prop]) -> bool {
    let mut seen = HashSet::new();
    for p in props {
        if is_key_prop(p) {
            continue;
        }
        let name = match p {
            Prop::Attribute(a) => a.name.to_ascii_lowercase(),
            Prop::Binding(b) => b.name.to_ascii_lowercase(),
            _ => continue,
        };
        if !seen.insert(name) {
            return true;
        }
    }
    false
}

/// Elements that can be the root of a template: anything the HTML parser builds the same way
/// h() does when it is the only content of a <template>.
fn template_root_ok(node: &ElementNode) -> bool {
    let tag = node.tag.to_ascii_lowercase();
    if matches!(
        tag.as_str(),
        "svg" | "math" | "template" | "html" | "head" | "body" | "frameset" | "frame" | "textarea" | "title"
            | "script" | "style" | "xmp" | "iframe" | "noembed" | "noframes" | "noscript" | "plaintext" | "slot"
            | "image"
    ) {
        return false;
    }
    if !tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return false;
    }
    if VOID_ELEMENTS.contains(tag.as_str()) && !node.children.is_empty() {
        return false;
    }
    true
}

/// Whether `child` can sit inside its parent in a template without the HTML parser
/// rearranging it (inserting <tbody>, closing an open <p>, dropping or moving it).
fn template_child_ok(node: &ElementNode, parent: &str, ancestors: &[String]) -> bool {
    if !template_root_ok(node) {
        return false;
    }
    let child = node.tag.to_ascii_lowercase();
    let c = child.as_str();
    let in_any = |set: &[&str], v: &str| set.contains(&v);

    // Table structure.
    if c == "tr" && !in_any(&["thead", "tbody", "tfoot"], parent) {
        return false;
    }
    if in_any(&["td", "th"], c) && parent != "tr" {
        return false;
    }
    if in_any(&["thead", "tbody", "tfoot", "caption", "colgroup"], c) && parent != "table" {
        return false;
    }
    if c == "col" && parent != "colgroup" {
        return false;
    }
    match parent {
        "table" if !in_any(&["thead", "tbody", "tfoot", "caption", "colgroup"], c) => return false,
        "thead" | "tbody" | "tfoot" if c != "tr" => return false,
        "tr" if !in_any(&["td", "th"], c) => return false,
        "colgroup" if c != "col" => return false,
        "select" if !in_any(&["option", "optgroup", "hr"], c) => return false,
        "optgroup" if c != "option" => return false,
        "option" => return false,
        _ => {}
    }

    // An open <p> in button scope is closed by block-level start tags.
    if CLOSES_P.contains(c) {
        for a in ancestors.iter().rev() {
            if a == "p" {
                return false;
            }
            if SCOPE_BOUNDARIES.contains(a.as_str()) {
                break;
            }
        }
    }
    // A heading directly inside a heading closes it.
    let is_heading = |t: &str| matches!(t, "h1" | "h2" | "h3" | "h4" | "h5" | "h6");
    if is_heading(c) && is_heading(parent) {
        return false;
    }
    // Nested <a>, <button>, <form>, <li>, <dd>/<dt> are closed or dropped by the parser.
    let open_in = |target: &[&str], stop: &HashSet<&'static str>| {
        for a in ancestors.iter().rev() {
            if target.contains(&a.as_str()) {
                return true;
            }
            if stop.contains(a.as_str()) {
                return false;
            }
        }
        false
    };
    match c {
        "a" => {
            let stop: HashSet<&'static str> = ["td", "th", "caption", "applet", "object", "marquee", "template"].into_iter().collect();
            if open_in(&["a"], &stop) {
                return false;
            }
        }
        "button" => {
            if open_in(&["button"], &SCOPE_BOUNDARIES.iter().copied().filter(|t| *t != "button").collect()) {
                return false;
            }
        }
        "form" => {
            if ancestors.iter().any(|a| a == "form") {
                return false;
            }
        }
        "li" => {
            if open_in(&["li"], &LIST_BOUNDARIES) {
                return false;
            }
        }
        "dd" | "dt" => {
            if open_in(&["dd", "dt"], &LIST_BOUNDARIES) {
                return false;
            }
        }
        "nobr" => {
            if ancestors.iter().any(|a| a == "nobr") {
                return false;
            }
        }
        _ => {}
    }
    true
}

fn escape_html_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            // The parser would turn \r and \r\n into \n; h() keeps them.
            '\r' => out.push_str("&#13;"),
            '\u{0}' => out.push_str("&#65533;"),
            c => out.push(c),
        }
    }
    out
}

fn escape_html_attr(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '\r' => out.push_str("&#13;"),
            '\u{0}' => out.push_str("&#65533;"),
            c => out.push(c),
        }
    }
    out
}

fn json_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())
}

fn json_array(items: &[String]) -> String {
    serde_json::to_string(items).unwrap_or_else(|_| "[]".to_string())
}

fn is_simple_identifier(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn is_dotted_identifier_path(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '.')
}

#[cfg(test)]
mod loop_tests {
    use crate::main_compiler::{compile, CompileOptions, CompileTarget};

    fn client(src: &str, templates: bool) -> String {
        compile(src, CompileOptions { templates, ..Default::default() }).expect("compile").code
    }

    fn ssr(src: &str) -> String {
        compile(src, CompileOptions { target: CompileTarget::SSR, ..Default::default() })
            .expect("compile")
            .code
    }

    const ROW: &str = r#"<table><tbody><tr f-for="row in rows" :key="row.id"><td>{{ row.id }}</td><td>{{ row.label }}</td></tr></tbody></table>"#;

    #[test]
    fn key_is_never_rendered() {
        for templates in [true, false] {
            let code = client(ROW, templates);
            assert!(!code.contains(r#""key""#), "templates={templates}: {code}");
        }
        assert!(!ssr(ROW).contains(" key"), "{}", ssr(ROW));
        let static_key = client(r#"<div key="x" id="y"></div>"#, true);
        assert!(!static_key.contains("key="), "{static_key}");
    }

    #[test]
    fn key_on_a_component_is_still_a_prop() {
        let code = compile(
            r#"<div><MyComp f-for="row in rows" :key="row.id" /></div>"#,
            CompileOptions { components: ["MyComp".to_string()].into_iter().collect(), ..Default::default() },
        )
        .unwrap()
        .code;
        assert!(code.contains(r#""key": () =>"#), "{code}");
    }

    #[test]
    fn a_binding_reading_the_key_is_read_once() {
        let code = client(ROW, true);
        assert!(code.contains("_text(_$n2, String(row().id), null)"), "{code}");
        assert!(code.contains("() => String(row().label)"), "{code}");
        let h = client(ROW, false);
        assert!(h.contains("hText(String(row().id))"), "{h}");
        // row().id written out matches row.id
        let explicit = client(r#"<ul><li f-for="row in rows" :key="row().id" :title="row.id">{{ row().id }}</li></ul>"#, true);
        assert!(explicit.contains(r#"_bind(_$r, { "title": row().id }, _$fx)"#), "{explicit}");
        assert!(explicit.contains("String(row().id), null)"), "{explicit}");
    }

    #[test]
    fn a_row_collects_its_effects_in_one_array_literal() {
        // The benchmark row: one text and one attribute effect, a key read with none.
        let code = client(
            r#"<table><tbody><tr f-for="row in rows" :key="row.id" :class="sel() === row.id ? 'on' : ''"><td>{{ row.id }}</td><td>{{ row.label }}</td></tr></tbody></table>"#,
            true,
        );
        assert!(code.contains("_text(_$n2, String(row().id), null)\n"), "{code}");
        assert!(code.contains("const _$e1 = _text(_$n4, () => String(row().label), null)"), "{code}");
        assert!(code.contains(r#"const _$e2 = _attr(_$r, "class", () => "#), "{code}");
        assert!(code.contains("return { node: _$r, effects: [_$e1, _$e2] }"), "{code}");
        // The row's parent inserts the list, which pushes: it keeps the growing array.
        assert!(code.contains("const _$fx = []"), "{code}");
        assert!(code.contains("_insert(_$n2, hFor("), "{code}");
    }

    #[test]
    fn a_template_without_effects_has_an_empty_effects_literal() {
        let code = client(r#"<div><span>{{ "a" }}</span></div>"#, true);
        assert!(!code.contains("_$fx"), "{code}");
        assert!(code.contains("effects: []"), "{code}");
    }

    #[test]
    fn an_operation_that_pushes_keeps_the_growing_array() {
        let code = client(r#"<div><p :title="t()" @click="go()">{{ n() }}</p></div>"#, true);
        assert!(code.contains("const _$fx = []"), "{code}");
        assert!(code.contains("() => String(_ctx.n()), _$fx)"), "{code}");
        assert!(!code.contains("_$e1"), "{code}");
    }

    #[test]
    fn an_inner_loop_that_shadows_the_item_disables_the_outer_key() {
        let code = client(
            r#"<div><ul f-for="row in rows" :key="row.id"><li f-for="row in row.children">{{ row.id }}</li></ul></div>"#,
            true,
        );
        assert!(code.contains("() => String(row().id)"), "{code}");
    }

    #[test]
    fn a_property_path_key_is_a_function_of_the_plain_item() {
        let code = client(ROW, true);
        assert!(code.contains("(row) => row.id,\n        false,\n        true"), "{code}");
        // The row itself still reads the item through its accessor.
        assert!(code.contains("String(row().id)"), "{code}");
        let nested = client(r#"<ul><li f-for="(row, i) in rows" :key="row.meta.id">{{ i }}</li></ul>"#, true);
        assert!(nested.contains("(row, i) => row.meta.id,\n        false,\n        true"), "{nested}");
    }

    #[test]
    fn other_keys_keep_the_accessor_form() {
        for (key, expected) in [
            ("row().id", "(row, i) => row().id\n"),
            ("'k' + row.id", "(row, i) => 'k' + row().id\n"),
            ("i", "(row, i) => i\n"),
        ] {
            let code = client(&format!(r#"<ul><li f-for="(row, i) in rows" :key="{key}">x</li></ul>"#), true);
            assert!(code.contains(expected), "{key}: {code}");
            assert!(!code.contains("false,\n        true"), "{key}: {code}");
        }
        let unkeyed = client(r#"<ul><li f-for="row in rows">{{ row.id }}</li></ul>"#, true);
        assert!(!unkeyed.contains("false,\n        true"), "{unkeyed}");
    }

    #[test]
    fn identity_key_on_a_row_that_calls_the_accessor_is_a_plain_key() {
        let code = client(r#"<ul><li f-for="tag in tags" :key="tag">{{ tag().name }}</li></ul>"#, true);
        assert!(code.contains("(tag) => tag,\n        false,\n        true"), "{code}");
    }

    #[test]
    fn f_virtual_renders_a_virtual_list() {
        let code = client(
            r#"<table><tbody><tr f-for="row in rows" :key="row" f-virtual="30"><td>{{ row.id }}</td></tr></tbody></table>"#,
            true,
        );
        assert!(code.contains("hVirtualFor("), "{code}");
        assert!(!code.contains("hFor("), "{code}");
        assert!(code.contains("{ plainItems: true, plainKey: true, itemHeight: () => (30) }"), "{code}");
        // The directive is not rendered on the row.
        assert!(!code.contains("f-virtual"), "{code}");

        let by_id = client(r#"<ul><li f-for="row in rows" :key="row.id" f-virtual="rowHeight()">{{ row.id }}</li></ul>"#, true);
        assert!(by_id.contains("(row) => row.id,\n        { plainItems: false, plainKey: true, itemHeight: () => (_ctx.rowHeight()) }"), "{by_id}");

        // The height is read in the component's scope, even when it shares the item's name.
        let h = client(r#"<ul><li f-for="row in rows" f-virtual="row">x</li></ul>"#, false);
        assert!(h.contains("itemHeight: () => ((typeof _ctx.row === 'function'"), "{h}");

        // SSR renders every row, as without f-virtual.
        let plain = ssr(r#"<ul><li f-for="row in rows">{{ row.id }}</li></ul>"#);
        let virtual_list = ssr(r#"<ul><li f-for="row in rows" f-virtual="30">{{ row.id }}</li></ul>"#);
        assert_eq!(plain, virtual_list);
    }

    #[test]
    fn identity_key_passes_plain_items() {
        let code = client(r#"<ul><li f-for="tag in tags" :key="tag">{{ tag.name }}</li></ul>"#, true);
        assert!(code.contains("String(tag.name)"), "{code}");
        assert!(code.contains("(tag) => tag,\n        true"), "{code}");
        assert!(!code.contains("tag()"), "{code}");
    }

    #[test]
    fn identity_key_with_explicit_calls_keeps_the_accessor() {
        let code = client(r#"<ul><li f-for="tag in tags" :key="tag">{{ tag().name }}</li></ul>"#, true);
        assert!(code.contains("tag().name"), "{code}");
        // No plainItems: rows keep the accessor (the key alone is plain, see above).
        assert!(!code.contains("(tag) => tag,\n        true"), "{code}");
    }

    #[test]
    fn f_once_reads_values_once_and_is_never_hoisted() {
        let src = r#"<div><p f-once :title="t()" @click="hit">{{ count() }}</p></div>"#;
        for templates in [true, false] {
            let code = client(src, templates);
            // Nothing at module scope reads _ctx (that threw when the module loaded).
            let module_scope = code.split("export function render").next().unwrap();
            assert!(!module_scope.contains("_ctx"), "{code}");
            assert!(code.contains("hText(() => _untrack(() => String(_ctx.count())))"), "{code}");
            assert!(code.contains(r#""title": () => _untrack(() => _ctx.t())"#), "{code}");
            assert!(code.contains(r#""@click": { handler: _ctx.hit"#), "{code}");
            assert!(code.contains("_untrack"), "{code}");
            assert!(code.lines().next().unwrap().contains("_untrack"), "{code}");
        }
    }

    #[test]
    fn f_once_freezes_f_if_and_f_for_on_its_element_and_nothing_outside() {
        let src = r#"<div><b f-once f-if="show()">{{ a() }}</b><i f-for="r in rows" :key="r.id" f-once>{{ r.name }}</i><u>{{ live() }}</u></div>"#;
        for templates in [true, false] {
            let code = client(src, templates);
            assert!(code.contains("[() => _untrack(() => _ctx.show()), "), "{code}");
            assert!(code.contains("() => _untrack(() => (typeof _ctx.rows === 'function'"), "{code}");
            assert!(code.contains("_untrack(() => String(r().name))"), "{code}");
            assert!(code.contains("() => String(_ctx.live())"), "{code}");
            assert!(!code.contains("_untrack(() => String(_ctx.live()))"), "{code}");
        }
    }

    #[test]
    fn f_once_ssr_renders_its_values() {
        let code = ssr(r#"<div><p f-once>{{ count() }}</p></div>"#);
        assert!(code.contains("_ctx.count()"), "{code}");
    }

    #[test]
    fn a_leading_newline_in_pre_listing_and_textarea_is_dropped_as_the_html_parser_does() {
        let src = "<div><pre>\nline1\n  line2</pre><textarea>\r\nhi</textarea><pre>\n\ntwo</pre><listing>\nl</listing><pre>\n</pre><pre>keep\n</pre></div>";
        let h = client(src, false);
        assert!(h.contains(r#"h("pre", {}, [hText("line1\n  line2")]"#), "{h}");
        assert!(h.contains(r#"h("textarea", {}, [hText("hi")]"#), "{h}");
        assert!(h.contains(r#"h("pre", {}, [hText("\ntwo")]"#), "{h}");
        assert!(h.contains(r#"h("listing", {}, [hText("l")]"#), "{h}");
        assert!(h.contains(r#"h("pre", {}, []"#), "{h}");
        assert!(h.contains(r#"h("pre", {}, [hText("keep\n")]"#), "{h}");
        // Templates write the source as is: the parser drops the newline, as for SSR output.
        let t = client(src, true);
        assert!(t.contains(r#"<pre>\nline1\n  line2</pre>"#), "{t}");
        assert!(t.contains(r#"<pre>\n\ntwo</pre>"#), "{t}");
        assert!(t.contains(r#"<listing>\nl</listing>"#), "{t}");
        assert!(t.contains(r#"h("textarea", {}, [hText("hi")]"#), "{t}");
        // SSR output keeps the source newline, which the browser drops.
        let s = ssr(src);
        assert!(s.contains(r#""\nline1\n  line2""#), "{s}");
    }
}