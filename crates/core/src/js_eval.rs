//! Moonshot C: Bounded `oxc_parser` Symbolic Pre-Paint JS Micro-Evaluator.
//!
//! Evaluates tiny (<= 8 KB) synchronous `<head>` / pre-paint scripts (e.g. `@nuxtjs/color-mode`,
//! VitePress, Tailwind `_updateTheme`, `example.com/s.js`, `client-nojs` -> `client-js`)
//! under Lighthouse's default incognito light-mode profile with strict fuel caps (512 steps,
//! depth 8, 32 mutations, 8 KB inserted HTML). Zero host I/O, zero unbounded loops, zero
//! side effects on `Unknown` branches.

use std::collections::HashMap;

use crate::html::{Document, NodeId};

#[cfg(feature = "js-ast")]
pub(crate) mod dom_ready;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DomTarget {
  Html,
  Head,
  Body,
  ChildOf { parent: Box<DomTarget>, index: usize },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InsertPosition {
  BeforeBegin,
  AfterBegin,
  BeforeEnd,
  AfterEnd,
}

#[derive(Debug, Clone)]
pub enum DomMutation {
  AddClass(DomTarget, String),
  RemoveClass(DomTarget, String),
  SetAttr(DomTarget, String, String),
  SetClassName(DomTarget, String),
  InsertHtml {
    target: DomTarget,
    position: InsertPosition,
    html: String,
  },
}

#[derive(Debug, Clone, Default)]
pub struct PrepaintEvalResult {
  pub mutations: Vec<DomMutation>,
  pub scripts_evaluated: usize,
  pub has_uncertain_theme_branch: bool,
  pub root_added_dark: bool,
  pub root_added_light: bool,
}

#[cfg(not(feature = "js-ast"))]
pub fn eval_prepaint_scripts(
  _doc: &Document,
  _scripts: &[&str],
  _viewport_w: f64,
  _is_desktop: bool,
) -> PrepaintEvalResult {
  PrepaintEvalResult::default()
}

#[cfg(feature = "js-ast")]
pub fn eval_prepaint_scripts(
  doc: &Document,
  scripts: &[&str],
  viewport_w: f64,
  is_desktop: bool,
) -> PrepaintEvalResult {
  use oxc_allocator::Allocator;
  use oxc_parser::Parser;
  use oxc_span::SourceType;

  let mut out = PrepaintEvalResult::default();
  let ua = if is_desktop {
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"
  } else {
    "Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36"
  };

  let mut total_inserted_html = 0usize;

  for &code in scripts {
    if code.len() > 8_192 || code.trim().is_empty() {
      continue;
    }
    // Only evaluate scripts that actually touch DOM/classList/theme/insertAdjacentHTML
    if !(code.contains("documentElement")
      || code.contains("document.body")
      || code.contains("document.head")
      || code.contains("classList")
      || code.contains("className")
      || code.contains("insertAdjacentHTML")
      || code.contains("setAttribute"))
    {
      continue;
    }

    let allocator = Allocator::default();
    let ret = Parser::new(&allocator, code, SourceType::cjs()).parse();
    if ret.panicked {
      continue;
    }

    let mut ev = Evaluator {
      doc,
      code,
      viewport_w,
      ua,
      steps: 0,
      max_steps: 512,
      depth: 0,
      max_depth: 8,
      scopes: vec![HashMap::new()],
      fns: Vec::new(),
      mutations: &mut out.mutations,
      total_inserted_html: &mut total_inserted_html,
      has_uncertain_branch: false,
      returned: None,
    };

    ev.eval_block(&ret.program.body);
    out.scripts_evaluated += 1;
    if ev.has_uncertain_branch && (code.contains("dark") || code.contains("light") || code.contains("theme")) {
      out.has_uncertain_theme_branch = true;
    }
  }

  for m in &out.mutations {
    match m {
      DomMutation::AddClass(DomTarget::Html, c) => {
        if c == "dark" || c == "dark-mode" {
          out.root_added_dark = true;
        } else if c == "light" || c == "light-mode" {
          out.root_added_light = true;
        }
      }
      DomMutation::SetAttr(DomTarget::Html, k, v) if k == "data-theme" || k == "data-color-mode" => {
        if v.eq_ignore_ascii_case("dark") {
          out.root_added_dark = true;
        } else if v.eq_ignore_ascii_case("light") {
          out.root_added_light = true;
        }
      }
      _ => {}
    }
  }

  out
}

#[cfg(feature = "js-ast")]
mod vm {
  use super::*;
  use oxc_ast::ast::*;

  #[derive(Debug, Clone)]
  pub enum SymVal {
    Undefined,
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    RegexLit(String, bool), // (pattern, case_insensitive)
    Window,
    Document,
    Navigator,
    Storage,
    Dom(DomTarget),
    ClassList(DomTarget),
    Children(DomTarget),
    MatchMedia { matches: bool },
    Fn(usize),
    Unknown,
  }

  impl SymVal {
    pub fn truthy(&self) -> Option<bool> {
      match self {
        SymVal::Undefined | SymVal::Null => Some(false),
        SymVal::Bool(b) => Some(*b),
        SymVal::Num(n) => Some(*n != 0.0 && !n.is_nan()),
        SymVal::Str(s) => Some(!s.is_empty()),
        SymVal::Unknown => None,
        _ => Some(true),
      }
    }

    pub fn as_str(&self) -> Option<String> {
      match self {
        SymVal::Str(s) => Some(s.clone()),
        SymVal::Num(n) => Some(format!("{}", n)),
        SymVal::Bool(b) => Some(if *b { "true" } else { "false" }.to_string()),
        _ => None,
      }
    }
  }

  pub struct FnEntry<'a> {
    pub params: Vec<String>,
    pub body: &'a [Statement<'a>],
    pub expr_body: Option<&'a Expression<'a>>,
  }

  pub struct Evaluator<'a, 'b> {
    pub doc: &'b Document,
    pub code: &'a str,
    pub viewport_w: f64,
    pub ua: &'b str,
    pub steps: usize,
    pub max_steps: usize,
    pub depth: usize,
    pub max_depth: usize,
    pub scopes: Vec<HashMap<String, SymVal>>,
    pub fns: Vec<FnEntry<'a>>,
    pub mutations: &'b mut Vec<DomMutation>,
    pub total_inserted_html: &'b mut usize,
    pub has_uncertain_branch: bool,
    pub returned: Option<SymVal>,
  }

  impl<'a, 'b> Evaluator<'a, 'b> {
    fn tick(&mut self) -> bool {
      self.steps += 1;
      self.steps <= self.max_steps
    }

    fn get_var(&self, name: &str) -> SymVal {
      for scope in self.scopes.iter().rev() {
        if let Some(v) = scope.get(name) {
          return v.clone();
        }
      }
      match name {
        "window" | "globalThis" | "self" => SymVal::Window,
        "document" => SymVal::Document,
        "navigator" => SymVal::Navigator,
        "localStorage" | "sessionStorage" => SymVal::Storage,
        "undefined" => SymVal::Undefined,
        _ => SymVal::Unknown,
      }
    }

    fn set_var(&mut self, name: &str, val: SymVal, declare: bool) {
      if declare {
        if let Some(top) = self.scopes.last_mut() {
          top.insert(name.to_string(), val);
        }
        return;
      }
      for scope in self.scopes.iter_mut().rev() {
        if scope.contains_key(name) {
          scope.insert(name.to_string(), val);
          return;
        }
      }
      if let Some(top) = self.scopes.last_mut() {
        top.insert(name.to_string(), val);
      }
    }

    fn register_fn(
      &mut self,
      params: &FormalParameters<'a>,
      body: &'a [Statement<'a>],
      expr_body: Option<&'a Expression<'a>>,
    ) -> usize {
      let names: Vec<String> = params
        .items
        .iter()
        .filter_map(|p| match &p.pattern.kind {
          BindingPatternKind::BindingIdentifier(id) => Some(id.name.to_string()),
          BindingPatternKind::AssignmentPattern(ap) => match &ap.left.kind {
            BindingPatternKind::BindingIdentifier(id) => Some(id.name.to_string()),
            _ => None,
          },
          _ => None,
        })
        .collect();
      let idx = self.fns.len();
      self.fns.push(FnEntry { params: names, body, expr_body });
      idx
    }

    fn hoist_functions(&mut self, stmts: &'a [Statement<'a>]) {
      for stmt in stmts {
        if let Statement::FunctionDeclaration(fd) = stmt
          && let (Some(id), Some(body)) = (&fd.id, &fd.body) {
            let fn_idx = self.register_fn(&fd.params, &body.statements, None);
            self.set_var(id.name.as_str(), SymVal::Fn(fn_idx), true);
          }
      }
    }

    pub fn eval_block(&mut self, stmts: &'a [Statement<'a>]) {
      self.hoist_functions(stmts);
      for stmt in stmts {
        if !self.tick() || self.returned.is_some() {
          break;
        }
        self.eval_stmt(stmt);
      }
    }

    fn eval_stmt(&mut self, stmt: &'a Statement<'a>) {
      match stmt {
        Statement::ExpressionStatement(es) => {
          let _ = self.eval_expr(&es.expression);
        }
        Statement::VariableDeclaration(vd) => {
          for decl in &vd.declarations {
            let val = decl
              .init
              .as_ref()
              .map(|e| self.eval_expr(e))
              .unwrap_or(SymVal::Undefined);
            if let BindingPatternKind::BindingIdentifier(id) = &decl.id.kind {
              self.set_var(id.name.as_str(), val, true);
            }
          }
        }
        Statement::BlockStatement(bs) => {
          self.scopes.push(HashMap::new());
          self.eval_block(&bs.body);
          self.scopes.pop();
        }
        Statement::IfStatement(ifs) => {
          let test = self.eval_expr(&ifs.test);
          match test.truthy() {
            Some(true) => self.eval_stmt(&ifs.consequent),
            Some(false) => {
              if let Some(alt) = &ifs.alternate {
                self.eval_stmt(alt);
              }
            }
            None => {
              // Soundness: never execute mutations on Unknown branches
              self.has_uncertain_branch = true;
            }
          }
        }
        Statement::TryStatement(ts) => {
          self.scopes.push(HashMap::new());
          self.eval_block(&ts.block.body);
          self.scopes.pop();
        }
        Statement::ReturnStatement(rs) => {
          let v = rs
            .argument
            .as_ref()
            .map(|e| self.eval_expr(e))
            .unwrap_or(SymVal::Undefined);
          self.returned = Some(v);
        }
        Statement::ForStatement(fs) => {
          self.scopes.push(HashMap::new());
          if let Some(ForStatementInit::VariableDeclaration(vd)) = &fs.init {
            for decl in &vd.declarations {
              let val = decl.init.as_ref().map(|e| self.eval_expr(e)).unwrap_or(SymVal::Undefined);
              if let BindingPatternKind::BindingIdentifier(id) = &decl.id.kind {
                self.set_var(id.name.as_str(), val, true);
              }
            }
          }
          for _ in 0..16 {
            if !self.tick() || self.returned.is_some() {
              break;
            }
            if let Some(test) = &fs.test
              && self.eval_expr(test).truthy() != Some(true) {
                break;
              }
            self.eval_stmt(&fs.body);
            if let Some(upd) = &fs.update {
              let _ = self.eval_expr(upd);
            }
          }
          self.scopes.pop();
        }
        Statement::FunctionDeclaration(_) => {} // already hoisted
        _ => {}
      }
    }

    fn eval_expr(&mut self, expr: &'a Expression<'a>) -> SymVal {
      if !self.tick() {
        return SymVal::Unknown;
      }
      match expr {
        Expression::ParenthesizedExpression(pe) => self.eval_expr(&pe.expression),
        Expression::StringLiteral(s) => SymVal::Str(s.value.to_string()),
        Expression::NumericLiteral(n) => SymVal::Num(n.value),
        Expression::BooleanLiteral(b) => SymVal::Bool(b.value),
        Expression::NullLiteral(_) => SymVal::Null,
        Expression::RegExpLiteral(re) => {
          // Slice raw source text directly to avoid pulling `oxc_regular_expression` Display into WASM!
          let raw = self
            .code
            .get(re.span.start as usize..re.span.end as usize)
            .unwrap_or("");
          let inner = raw
            .strip_prefix('/')
            .and_then(|s| s.rsplit_once('/'))
            .map(|(p, _)| p)
            .unwrap_or("");
          SymVal::RegexLit(inner.to_string(), re.regex.flags.contains(RegExpFlags::I))
        }
        Expression::TemplateLiteral(tl) => {
          let mut out = String::new();
          for (i, q) in tl.quasis.iter().enumerate() {
            out.push_str(q.value.raw.as_str());
            if let Some(e) = tl.expressions.get(i) {
              let Some(s) = self.eval_expr(e).as_str() else {
                return SymVal::Unknown;
              };
              out.push_str(&s);
            }
          }
          SymVal::Str(out)
        }
        Expression::Identifier(id) => self.get_var(id.name.as_str()),
        Expression::UnaryExpression(ue) => {
          let v = self.eval_expr(&ue.argument);
          match ue.operator {
            UnaryOperator::LogicalNot => v.truthy().map(|b| SymVal::Bool(!b)).unwrap_or(SymVal::Unknown),
            UnaryOperator::Typeof => match v {
              SymVal::Undefined => SymVal::Str("undefined".to_string()),
              SymVal::Null | SymVal::Window | SymVal::Document | SymVal::Dom(_) => {
                SymVal::Str("object".to_string())
              }
              SymVal::Bool(_) => SymVal::Str("boolean".to_string()),
              SymVal::Num(_) => SymVal::Str("number".to_string()),
              SymVal::Str(_) => SymVal::Str("string".to_string()),
              SymVal::Fn(_) => SymVal::Str("function".to_string()),
              _ => SymVal::Unknown,
            },
            UnaryOperator::UnaryNegation => match v {
              SymVal::Num(n) => SymVal::Num(-n),
              _ => SymVal::Unknown,
            },
            UnaryOperator::Void => SymVal::Undefined,
            _ => SymVal::Unknown,
          }
        }
        Expression::LogicalExpression(le) => {
          let lhs = self.eval_expr(&le.left);
          match le.operator {
            LogicalOperator::Or => match lhs.truthy() {
              Some(true) => lhs,
              Some(false) => self.eval_expr(&le.right),
              None => SymVal::Unknown,
            },
            LogicalOperator::And => match lhs.truthy() {
              Some(false) => lhs,
              Some(true) => self.eval_expr(&le.right),
              None => SymVal::Unknown,
            },
            LogicalOperator::Coalesce => match lhs {
              SymVal::Null | SymVal::Undefined => self.eval_expr(&le.right),
              SymVal::Unknown => SymVal::Unknown,
              _ => lhs,
            },
          }
        }
        Expression::ConditionalExpression(ce) => match self.eval_expr(&ce.test).truthy() {
          Some(true) => self.eval_expr(&ce.consequent),
          Some(false) => self.eval_expr(&ce.alternate),
          None => {
            self.has_uncertain_branch = true;
            SymVal::Unknown
          }
        },
        Expression::BinaryExpression(be) => {
          let l = self.eval_expr(&be.left);
          let r = self.eval_expr(&be.right);
          match be.operator {
            BinaryOperator::StrictEquality | BinaryOperator::Equality => match (&l, &r) {
              (SymVal::Str(a), SymVal::Str(b)) => SymVal::Bool(a == b),
              (SymVal::Bool(a), SymVal::Bool(b)) => SymVal::Bool(a == b),
              (SymVal::Num(a), SymVal::Num(b)) => SymVal::Bool((a - b).abs() < 1e-9),
              (SymVal::Null, SymVal::Null) | (SymVal::Undefined, SymVal::Undefined) => SymVal::Bool(true),
              (SymVal::Null, SymVal::Undefined) | (SymVal::Undefined, SymVal::Null) => {
                SymVal::Bool(be.operator == BinaryOperator::Equality)
              }
              (SymVal::Unknown, _) | (_, SymVal::Unknown) => SymVal::Unknown,
              _ => SymVal::Bool(false),
            },
            BinaryOperator::StrictInequality | BinaryOperator::Inequality => match (&l, &r) {
              (SymVal::Str(a), SymVal::Str(b)) => SymVal::Bool(a != b),
              (SymVal::Bool(a), SymVal::Bool(b)) => SymVal::Bool(a != b),
              (SymVal::Num(a), SymVal::Num(b)) => SymVal::Bool((a - b).abs() >= 1e-9),
              (SymVal::Null, SymVal::Null) | (SymVal::Undefined, SymVal::Undefined) => SymVal::Bool(false),
              (SymVal::Unknown, _) | (_, SymVal::Unknown) => SymVal::Unknown,
              _ => SymVal::Bool(true),
            },
            BinaryOperator::Addition => match (&l, &r) {
              (SymVal::Num(a), SymVal::Num(b)) => SymVal::Num(a + b),
              (SymVal::Str(a), b) => b.as_str().map(|bs| SymVal::Str(format!("{}{}", a, bs))).unwrap_or(SymVal::Unknown),
              (a, SymVal::Str(b)) => a.as_str().map(|as_| SymVal::Str(format!("{}{}", as_, b))).unwrap_or(SymVal::Unknown),
              _ => SymVal::Unknown,
            },
            BinaryOperator::LessThan => match (l, r) {
              (SymVal::Num(a), SymVal::Num(b)) => SymVal::Bool(a < b),
              _ => SymVal::Unknown,
            },
            BinaryOperator::GreaterThan => match (l, r) {
              (SymVal::Num(a), SymVal::Num(b)) => SymVal::Bool(a > b),
              _ => SymVal::Unknown,
            },
            BinaryOperator::In => match (l, r) {
              (SymVal::Str(k), SymVal::Window) => {
                SymVal::Bool(matches!(k.as_str(), "localStorage" | "sessionStorage" | "matchMedia" | "document"))
              }
              (SymVal::Str(_), SymVal::Storage) => SymVal::Bool(false),
              _ => SymVal::Unknown,
            },
            _ => SymVal::Unknown,
          }
        }
        Expression::AssignmentExpression(ae) => {
          let val = self.eval_expr(&ae.right);
          match &ae.left {
            AssignmentTarget::AssignmentTargetIdentifier(id) => {
              self.set_var(id.name.as_str(), val.clone(), false);
            }
            AssignmentTarget::StaticMemberExpression(sm) => {
              let obj = self.eval_expr(&sm.object);
              let prop = sm.property.name.as_str();
              match obj {
                SymVal::Window => {
                  self.set_var(prop, val.clone(), false);
                }
                SymVal::Dom(target) if prop == "className" => {
                  if let SymVal::Str(s) = &val
                    && self.mutations.len() < 32 {
                      self.mutations.push(DomMutation::SetClassName(target, s.clone()));
                    }
                }
                _ => {}
              }
            }
            _ => {}
          }
          val
        }
        Expression::UpdateExpression(ue) => {
          if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = &ue.argument
            && let SymVal::Num(n) = self.get_var(id.name.as_str()) {
              let next = if ue.operator == UpdateOperator::Increment { n + 1.0 } else { n - 1.0 };
              self.set_var(id.name.as_str(), SymVal::Num(next), false);
              return SymVal::Num(if ue.prefix { next } else { n });
            }
          SymVal::Unknown
        }
        Expression::SequenceExpression(seq) => {
          let mut last = SymVal::Undefined;
          for e in &seq.expressions {
            last = self.eval_expr(e);
          }
          last
        }
        Expression::FunctionExpression(fe) => {
          if let Some(body) = &fe.body {
            let idx = self.register_fn(&fe.params, &body.statements, None);
            SymVal::Fn(idx)
          } else {
            SymVal::Unknown
          }
        }
        Expression::ArrowFunctionExpression(af) => {
          let expr_body = if af.expression {
            af.body.statements.first().and_then(|s| match s {
              Statement::ExpressionStatement(es) => Some(&es.expression),
              _ => None,
            })
          } else {
            None
          };
          let idx = self.register_fn(&af.params, &af.body.statements, expr_body);
          SymVal::Fn(idx)
        }
        Expression::StaticMemberExpression(sm) => {
          let obj = self.eval_expr(&sm.object);
          self.get_prop(obj, sm.property.name.as_str())
        }
        Expression::ComputedMemberExpression(cm) => {
          let obj = self.eval_expr(&cm.object);
          let key = self.eval_expr(&cm.expression);
          match (obj, key) {
            (SymVal::Children(parent), SymVal::Num(idx)) if idx >= 0.0 => {
              SymVal::Dom(DomTarget::ChildOf {
                parent: Box::new(parent),
                index: idx as usize,
              })
            }
            (obj, SymVal::Str(k)) => self.get_prop(obj, &k),
            _ => SymVal::Unknown,
          }
        }
        Expression::ChainExpression(ce) => match &ce.expression {
          ChainElement::CallExpression(call) => self.eval_call(call),
          ChainElement::StaticMemberExpression(sm) => {
            let obj = self.eval_expr(&sm.object);
            if matches!(obj, SymVal::Null | SymVal::Undefined) {
              SymVal::Undefined
            } else {
              self.get_prop(obj, sm.property.name.as_str())
            }
          }
          _ => SymVal::Unknown,
        },
        Expression::CallExpression(call) => self.eval_call(call),
        _ => SymVal::Unknown,
      }
    }

    fn get_prop(&self, obj: SymVal, prop: &str) -> SymVal {
      match obj {
        SymVal::Window => match prop {
          "document" => SymVal::Document,
          "navigator" => SymVal::Navigator,
          "localStorage" | "sessionStorage" => SymVal::Storage,
          "innerWidth" => SymVal::Num(self.viewport_w),
          other => self.get_var(other),
        },
        SymVal::Document => match prop {
          "documentElement" => SymVal::Dom(DomTarget::Html),
          "head" => SymVal::Dom(DomTarget::Head),
          "body" => SymVal::Dom(DomTarget::Body),
          _ => SymVal::Unknown,
        },
        SymVal::Navigator => match prop {
          "userAgent" => SymVal::Str(self.ua.to_string()),
          _ => SymVal::Unknown,
        },
        SymVal::Storage => SymVal::Undefined, // empty incognito storage
        SymVal::Dom(target) => match prop {
          "classList" => SymVal::ClassList(target),
          "children" => SymVal::Children(target),
          "className" => {
            let cls = self
              .resolve_target(&target)
              .and_then(|nid| self.doc.element(nid))
              .and_then(|el| el.attr("class"))
              .unwrap_or("");
            SymVal::Str(cls.to_string())
          }
          _ => SymVal::Unknown,
        },
        SymVal::MatchMedia { matches } if prop == "matches" => SymVal::Bool(matches),
        _ => SymVal::Unknown,
      }
    }

    fn resolve_target(&self, target: &DomTarget) -> Option<NodeId> {
      match target {
        DomTarget::Html => self.doc.html_node,
        DomTarget::Head => self.doc.head_node,
        DomTarget::Body => self.doc.body_node,
        DomTarget::ChildOf { parent, index } => {
          let pid = self.resolve_target(parent)?;
          self
            .doc
            .children(pid)
            .filter(|&c| self.doc.element(c).is_some())
            .nth(*index)
        }
      }
    }

    fn eval_call(&mut self, call: &'a CallExpression<'a>) -> SymVal {
      let args: Vec<SymVal> = call
        .arguments
        .iter()
        .map(|a| match a {
          Argument::SpreadElement(_) => SymVal::Unknown,
          other => other.as_expression().map(|e| self.eval_expr(e)).unwrap_or(SymVal::Unknown),
        })
        .collect();

      // Method calls: obj.method(...)
      if let Expression::StaticMemberExpression(sm) = &call.callee {
        let obj = self.eval_expr(&sm.object);
        let method = sm.property.name.as_str();
        return self.eval_method_call(obj, method, args);
      }

      // Direct function or IIFE call
      let callee = self.eval_expr(&call.callee);
      if let SymVal::Fn(fn_idx) = callee {
        return self.invoke_fn(fn_idx, args);
      }
      if let Expression::Identifier(id) = &call.callee
        && id.name == "matchMedia" {
          return self.eval_match_media(args.first());
        }
      SymVal::Unknown
    }

    fn eval_method_call(&mut self, obj: SymVal, method: &str, args: Vec<SymVal>) -> SymVal {
      match obj {
        SymVal::Window => {
          if method == "matchMedia" {
            return self.eval_match_media(args.first());
          }
          if let SymVal::Fn(fn_idx) = self.get_var(method) {
            return self.invoke_fn(fn_idx, args);
          }
          SymVal::Unknown
        }
        SymVal::Storage => match method {
          "getItem" => SymVal::Null,
          _ => SymVal::Undefined,
        },
        SymVal::ClassList(target) => {
          match method {
            "add" => {
              for a in args {
                if let SymVal::Str(cls) = a
                  && !cls.is_empty() && self.mutations.len() < 32 {
                    self.mutations.push(DomMutation::AddClass(target.clone(), cls));
                  }
              }
            }
            "remove" => {
              for a in args {
                if let SymVal::Str(cls) = a
                  && !cls.is_empty() && self.mutations.len() < 32 {
                    self.mutations.push(DomMutation::RemoveClass(target.clone(), cls));
                  }
              }
            }
            "toggle" => {
              if let Some(SymVal::Str(cls)) = args.first()
                && let Some(force) = args.get(1).and_then(|v| v.truthy())
                  && self.mutations.len() < 32 {
                    if force {
                      self.mutations.push(DomMutation::AddClass(target, cls.clone()));
                    } else {
                      self.mutations.push(DomMutation::RemoveClass(target, cls.clone()));
                    }
                  }
            }
            _ => {}
          }
          SymVal::Undefined
        }
        SymVal::Dom(target) => match method {
          "getAttribute" => {
            if let Some(SymVal::Str(attr)) = args.first() {
              if let Some(nid) = self.resolve_target(&target)
                && let Some(v) = self.doc.element(nid).and_then(|el| el.attr(attr)) {
                  return SymVal::Str(v.to_string());
                }
              return SymVal::Null;
            }
            SymVal::Null
          }
          "setAttribute" => {
            if let (Some(SymVal::Str(k)), Some(v)) = (args.first(), args.get(1).and_then(|x| x.as_str()))
              && self.mutations.len() < 32 {
                self.mutations.push(DomMutation::SetAttr(target, k.clone(), v));
              }
            SymVal::Undefined
          }
          "insertAdjacentHTML" => {
            if let (Some(SymVal::Str(pos_s)), Some(SymVal::Str(html))) = (args.first(), args.get(1)) {
              let pos = match pos_s.to_ascii_lowercase().as_str() {
                "beforebegin" => Some(InsertPosition::BeforeBegin),
                "afterbegin" => Some(InsertPosition::AfterBegin),
                "beforeend" => Some(InsertPosition::BeforeEnd),
                "afterend" => Some(InsertPosition::AfterEnd),
                _ => None,
              };
              if let Some(position) = pos
                && self.mutations.len() < 32 && *self.total_inserted_html + html.len() <= 8_192 {
                  *self.total_inserted_html += html.len();
                  self.mutations.push(DomMutation::InsertHtml {
                    target,
                    position,
                    html: html.clone(),
                  });
                }
            }
            SymVal::Undefined
          }
          _ => SymVal::Unknown,
        },
        SymVal::Str(s) => match method {
          "replace" => {
            if let (Some(SymVal::Str(pat)), Some(SymVal::Str(rep))) = (args.first(), args.get(1)) {
              return SymVal::Str(s.replacen(pat.as_str(), rep.as_str(), 1));
            }
            SymVal::Unknown
          }
          "trim" => SymVal::Str(s.trim().to_string()),
          "includes" => {
            if let Some(SymVal::Str(sub)) = args.first() {
              return SymVal::Bool(s.contains(sub.as_str()));
            }
            SymVal::Unknown
          }
          _ => SymVal::Unknown,
        },
        SymVal::RegexLit(pat, ci) if method == "test" => {
          if let Some(SymVal::Str(hay)) = args.first() {
            // Simple literal/alternation regex without pulling in `regex` crate
            if !pat.contains('[') && !pat.contains('(') && !pat.contains('*') && !pat.contains('+') && !pat.contains('\\') {
              let matched = pat.split('|').any(|alt| {
                if ci {
                  hay.to_ascii_lowercase().contains(&alt.to_ascii_lowercase())
                } else {
                  hay.contains(alt)
                }
              });
              return SymVal::Bool(matched);
            }
          }
          SymVal::Unknown
        }
        _ => SymVal::Unknown,
      }
    }

    fn eval_match_media(&self, arg: Option<&SymVal>) -> SymVal {
      let Some(SymVal::Str(q)) = arg else {
        return SymVal::MatchMedia { matches: false };
      };
      let lower = q.to_ascii_lowercase();
      let matches = if lower.contains("prefers-color-scheme: dark") || lower.contains("prefers-color-scheme:dark") {
        false // Lighthouse default light mode
      } else { lower.contains("prefers-color-scheme: light") || lower.contains("prefers-color-scheme:light") };
      SymVal::MatchMedia { matches }
    }

    fn invoke_fn(&mut self, fn_idx: usize, args: Vec<SymVal>) -> SymVal {
      if self.depth >= self.max_depth || fn_idx >= self.fns.len() {
        return SymVal::Unknown;
      }
      self.depth += 1;
      let params = self.fns[fn_idx].params.clone();
      let body = self.fns[fn_idx].body;
      let expr_body = self.fns[fn_idx].expr_body;

      let mut frame = HashMap::new();
      for (i, name) in params.into_iter().enumerate() {
        frame.insert(name, args.get(i).cloned().unwrap_or(SymVal::Undefined));
      }
      self.scopes.push(frame);
      let prev_ret = self.returned.take();

      let res = if let Some(eb) = expr_body {
        self.eval_expr(eb)
      } else {
        self.eval_block(body);
        self.returned.take().unwrap_or(SymVal::Undefined)
      };

      self.returned = prev_ret;
      self.scopes.pop();
      self.depth -= 1;
      res
    }
  }
}

#[cfg(feature = "js-ast")]
use vm::Evaluator;
