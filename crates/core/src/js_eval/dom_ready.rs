//! Recognize synchronous DOM-ready edits for the accessibility projection.

use oxc_allocator::Allocator;
use oxc_ast::ast::{
  Argument, AssignmentExpression, AssignmentTarget, CallExpression, Expression, FunctionBody,
  Statement, StringLiteral,
};
use oxc_parser::Parser;
use oxc_span::SourceType;

pub(crate) const MAX_SCRIPT_BYTES: usize = 8_192;
const MAX_SCRIPT_STATEMENTS: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Edit {
  Attribute {
    id: String,
    name: &'static str,
    value: Option<String>,
  },
  Color {
    id: String,
    value: String,
  },
}

impl Edit {
  pub(crate) fn id(&self) -> &str {
    match self {
      Self::Attribute { id, .. } | Self::Color { id, .. } => id,
    }
  }
}

/// Append one list of edits per registered listener, in registration order.
/// An unsupported or over-budget script leaves both outputs unchanged.
pub(crate) fn collect(
  code: &str,
  handlers: &mut Vec<Vec<Edit>>,
  remaining_edits: &mut usize,
) -> bool {
  if code.len() > MAX_SCRIPT_BYTES {
    return false;
  }
  if code.trim().is_empty() {
    return true;
  }
  if !code.contains("DOMContentLoaded") {
    return false;
  }

  let allocator = Allocator::default();
  let parsed = Parser::new(&allocator, code, SourceType::cjs()).parse();
  let program = &parsed.program;
  if parsed.panicked
    || !parsed.errors.is_empty()
    || program
      .directives
      .iter()
      .any(|d| string_literal(&d.expression).is_none())
  {
    return false;
  }

  let Some(mut statement_fuel) = MAX_SCRIPT_STATEMENTS.checked_sub(program.body.len()) else {
    return false;
  };
  let mut staged = Vec::new();
  let mut edit_fuel = *remaining_edits;
  for statement in &program.body {
    if matches!(statement, Statement::EmptyStatement(_)) {
      continue;
    }
    // Other top-level code could change bindings, replace DOM methods, or prevent registration.
    let Statement::ExpressionStatement(statement) = statement else {
      return false;
    };
    let Some(body) = listener_body(&statement.expression) else {
      return false;
    };
    let Some(fuel) = statement_fuel.checked_sub(body.statements.len()) else {
      return false;
    };
    statement_fuel = fuel;
    let Some(edits) = collect_handler(body, &mut edit_fuel) else {
      return false;
    };
    if !edits.is_empty() {
      staged.push(edits);
    }
  }
  handlers.extend(staged);
  *remaining_edits = edit_fuel;
  true
}

fn listener_body<'a, 'ast>(expression: &'a Expression<'ast>) -> Option<&'a FunctionBody<'ast>> {
  let (object, call) = member_call(expression, "addEventListener")?;
  let [event, handler] = call.arguments.as_slice() else {
    return None;
  };
  if !is_document(object) || string_arg(event)? != "DOMContentLoaded" {
    return None;
  }
  match handler.as_expression()?.without_parentheses() {
    Expression::ArrowFunctionExpression(f)
      if !f.r#async && !f.expression && f.params.items.is_empty() && f.params.rest.is_none() =>
    {
      Some(&f.body)
    }
    Expression::FunctionExpression(f)
      if !f.r#async
        && !f.generator
        && f.id.is_none()
        && f.params.items.is_empty()
        && f.params.rest.is_none() =>
    {
      f.body.as_deref()
    }
    _ => None,
  }
}

fn collect_handler(body: &FunctionBody<'_>, edit_fuel: &mut usize) -> Option<Vec<Edit>> {
  if body
    .directives
    .iter()
    .any(|d| string_literal(&d.expression).is_none())
  {
    return None;
  }
  let mut edits = Vec::new();
  for statement in &body.statements {
    if matches!(statement, Statement::EmptyStatement(_)) {
      continue;
    }
    let Statement::ExpressionStatement(statement) = statement else {
      return None;
    };
    let edit = match statement.expression.without_parentheses() {
      Expression::AssignmentExpression(assignment) => color_edit(assignment)?,
      expression => attr_edit(expression)?,
    };
    *edit_fuel = edit_fuel.checked_sub(1)?;
    edits.push(edit);
  }
  Some(edits)
}

fn attr_edit(expression: &Expression<'_>) -> Option<Edit> {
  let (target, name, value) = if let Some((target, call)) = member_call(expression, "setAttribute")
  {
    let [name, value] = call.arguments.as_slice() else {
      return None;
    };
    (target, name, Some(string_arg(value)?))
  } else {
    let (target, call) = member_call(expression, "removeAttribute")?;
    let [name] = call.arguments.as_slice() else {
      return None;
    };
    (target, name, None)
  };
  let name = match string_arg(name)? {
    "aria-label" => "aria-label",
    "for" => "for",
    _ => return None,
  };
  Some(Edit::Attribute {
    id: element_id(target)?.to_owned(),
    name,
    value: value.map(str::to_owned),
  })
}

fn color_edit(assignment: &AssignmentExpression<'_>) -> Option<Edit> {
  let AssignmentTarget::StaticMemberExpression(color) = &assignment.left else {
    return None;
  };
  let Expression::StaticMemberExpression(style) = color.object.without_parentheses() else {
    return None;
  };
  if !assignment.operator.is_assign()
    || color.optional
    || color.property.name != "color"
    || style.optional
    || style.property.name != "style"
  {
    return None;
  }
  let Expression::StringLiteral(value) = assignment.right.without_parentheses() else {
    return None;
  };
  Some(Edit::Color {
    id: element_id(&style.object)?.to_owned(),
    value: string_literal(value)?.to_owned(),
  })
}

fn element_id<'a>(expression: &'a Expression<'_>) -> Option<&'a str> {
  let (object, call) = member_call(expression, "getElementById")?;
  let [id] = call.arguments.as_slice() else {
    return None;
  };
  is_document(object).then_some(())?;
  string_arg(id)
}

fn is_document(expression: &Expression<'_>) -> bool {
  matches!(expression.without_parentheses(), Expression::Identifier(id) if id.name == "document")
}

fn member_call<'a, 'ast>(
  expression: &'a Expression<'ast>,
  method: &str,
) -> Option<(&'a Expression<'ast>, &'a CallExpression<'ast>)> {
  let Expression::CallExpression(call) = expression.without_parentheses() else {
    return None;
  };
  let Expression::StaticMemberExpression(member) = call.callee.without_parentheses() else {
    return None;
  };
  (!call.optional && !member.optional && member.property.name == method)
    .then_some((&member.object, call))
}

fn string_arg<'a>(arg: &'a Argument<'_>) -> Option<&'a str> {
  let Expression::StringLiteral(literal) = arg.as_expression()?.without_parentheses() else {
    return None;
  };
  string_literal(literal)
}

fn string_literal<'a>(literal: &'a StringLiteral<'_>) -> Option<&'a str> {
  // Oxc represents lone UTF-16 surrogates using a textual escape. Decimal escapes can also be
  // invalid under strict mode, whose early errors are outside this syntax-only pass.
  let raw = literal.raw.as_ref()?.as_str().as_bytes();
  let value = literal.value.as_str();
  (!value.contains("\\u")
    && !raw
      .windows(2)
      .any(|pair| pair[0] == b'\\' && pair[1].is_ascii_digit()))
  .then_some(value)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn collects_ordered_attribute_and_color_edits() {
    let code = r#"
      'use strict';
      document.addEventListener("DOMContentLoaded", () => {
        document.getElementById('first').setAttribute('aria-label', 'Open\x20settings');
        (document.getElementById('style-target').style.color = ('\x23\u0031\u0031\u0031'));
        document.getElementById('first').removeAttribute('for')
        document.getElementById('style-target').style.color = ''
      });
      document.addEventListener('DOMContentLoaded', function () {
        document.getElementById('second').setAttribute('for', 'control');
      });
    "#;
    let mut handlers = Vec::new();
    let mut remaining = 5;
    assert!(collect(code, &mut handlers, &mut remaining));
    assert_eq!(remaining, 0);
    assert_eq!(
      handlers,
      [
        vec![
          Edit::Attribute {
            id: "first".into(),
            name: "aria-label",
            value: Some("Open settings".into())
          },
          Edit::Color {
            id: "style-target".into(),
            value: "#111".into()
          },
          Edit::Attribute {
            id: "first".into(),
            name: "for",
            value: None
          },
          Edit::Color {
            id: "style-target".into(),
            value: String::new()
          }
        ],
        vec![Edit::Attribute {
          id: "second".into(),
          name: "for",
          value: Some("control".into())
        }],
      ]
    );
  }

  #[test]
  fn rejects_uncertain_or_invalid_scripts_transactionally() {
    let registration = "document.addEventListener('DOMContentLoaded', () => {";
    let edit = "document.getElementById('target').removeAttribute('aria-label');";
    let mut handlers = Vec::new();
    let mut remaining = 4;

    for extra in [
      "document.getElementById = fake;",
      "document.getElementById('target').style.color = getColor();",
      "document.getElementById('target').style.color = 1;",
      "document.getElementById('target').style.color += '#111';",
      "document.getElementById('target').style['color'] = '#111';",
      "document.getElementById('target')['style'].color = '#111';",
      "document.getElementById('target').style.backgroundColor = '#111';",
      "document.getElementById('target').setAttribute('style', 'color: #111');",
      "document.getElementById('target').removeAttribute('style');",
      "document.getElementById('target').setAttribute('color', '#111');",
      r"document.getElementById('target').style.color = '\uD800';",
      "document.getElementById('target').style.color = '#111'; throw Error();",
      "var document;",
      "if (condition) { return; }",
      "document.getElementById('target').setAttribute('for', value);",
      "document.getElementById('target')?.removeAttribute('for');",
    ] {
      let code = format!("{registration}{edit}}}); {registration}{edit}{extra}}});");
      assert!(!collect(&code, &mut handlers, &mut remaining), "{code}");
      assert!(handlers.is_empty());
      assert_eq!(remaining, 4);
    }

    for code in [
      format!("{registration}{edit}}}, true);"),
      format!("{registration}{edit}}}); document.getElementById = fake;"),
      format!("if (condition) {registration}{edit}}});"),
      format!("{registration}{edit}"),
    ] {
      assert!(!collect(&code, &mut handlers, &mut remaining), "{code}");
      assert!(handlers.is_empty());
      assert_eq!(remaining, 4);
    }
  }

  #[test]
  fn rejects_scripts_beyond_the_remaining_edit_budget() {
    let code = "document.addEventListener('DOMContentLoaded', () => {
      document.getElementById('target').setAttribute('aria-label', 'first');
      document.getElementById('target').style.color = '#111';
    });";
    let mut handlers = Vec::new();
    let mut remaining = 1;
    assert!(!collect(code, &mut handlers, &mut remaining));
    assert!(handlers.is_empty());
    assert_eq!(remaining, 1);
  }
}
