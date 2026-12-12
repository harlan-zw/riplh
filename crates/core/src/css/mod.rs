//! High-speed static CSS cascade engine (`cssparser` + `selectors`).
//! Features:
//! - Full `@layer` cascade ordering, MQ4 `(width >= X)` + `not` negation, `color: inherit`, `text-decoration: inherit`
//! - Pre-paint `<head>` theme class synthesis (`.dark` / `.light`)
//! - Split `is_a11y_hidden` (`display:none`/`visibility:hidden`) vs `is_visually_hidden` (`opacity:0`, `.sr-only`)
//! - DOM-class pre-filtering, `by_attr`/`root_only`/`:where`/`:is` bucketing, simple `.class` fast path,
//!   and parent-chained custom-property overlay (zero HashMap clones).

#[cfg(feature = "css-cache")]
pub mod cache;
pub mod color;

#[cfg(feature = "css-cache")]
pub use cache::{clear_stylesheet_cache, has_stylesheet, register_stylesheet};

use std::collections::{HashMap, HashSet};

use crate::html::{Document, NodeId};
use crate::input::StylesheetInput;
use crate::js_ast::compute_css_token_length;
use color::{Rgba, parse_color};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisplayMode {
  Block,
  Inline,
  InlineBlock,
  Flex,
  Grid,
  None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JustifyContentMode {
  Start,
  End,
  Center,
  SpaceBetween,
  SpaceAround,
  SpaceEvenly,
}

#[derive(Debug, Clone)]
pub struct FontFaceRule {
  pub font_family: String,
  pub font_display: Option<String>,
  pub src: Option<String>,
  pub unicode_range: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ComputedStyle {
  pub display: DisplayMode,
  pub display_none: bool,
  pub visibility_hidden: bool,
  pub opacity_zero: bool,
  pub opacity: f64,
  pub is_sr_only: bool,
  pub color: Rgba,
  pub background_color: Rgba,
  pub has_bg_image: bool,
  pub text_decoration_underline: bool,
  pub text_decoration_other: bool,
  pub has_border_bottom: bool,
  pub has_border_top: bool,
  pub has_outline: bool,
  pub font_size_px: f64,
  pub font_weight: u16,
  pub font_style_italic: bool,
  pub font_family_id: u32,
  pub line_height_px: Option<f64>,
  pub line_height_mult: Option<f64>,
  pub explicit_width_px: Option<f64>,
  pub explicit_height_px: Option<f64>,
  pub min_width_px: Option<f64>,
  pub min_height_px: Option<f64>,
  pub padding_top: f64,
  pub padding_right: f64,
  pub padding_bottom: f64,
  pub padding_left: f64,
  pub padding_x_px: f64,
  pub padding_y_px: f64,
  pub border_top_px: f32,
  pub border_right_px: f32,
  pub border_bottom_px: f32,
  pub border_left_px: f32,
  pub margin_top: f32,
  pub margin_right: f32,
  pub margin_bottom: f32,
  pub margin_left: f32,
  pub gap_px: f64,
  pub row_gap_px: f64,
  pub col_gap_px: f64,
  pub flex_column: bool,
  pub flex_wrap: bool,
  pub grid_horizontal: bool,
  pub aspect_ratio: Option<f64>,
  pub object_fit_non_fill: bool,
  pub overflow_hidden: bool,
  pub clip_zero: bool,
  pub is_out_of_flow: bool,
  pub is_fixed: bool,
  pub is_inline_level: bool,
  pub width_pct: Option<f32>,
  pub height_pct: Option<f32>,
  pub max_width_px: Option<f64>,
  pub max_height_px: Option<f64>,
  pub max_width_pct: Option<f32>,
  pub max_height_pct: Option<f32>,
  pub width_auto: bool,
  pub height_auto: bool,
  pub margin_left_auto: bool,
  pub margin_right_auto: bool,
  pub flex_grow: f32,
  pub flex_shrink: Option<f32>,
  pub justify_content: Option<JustifyContentMode>,
  pub has_inset_zero: bool,
  pub has_pseudo_content: bool,
  pub is_icon_font: bool,
  pub pointer_events_none: bool,
  pub image_rendering_pixelated: bool,
  pub css_width_explicit: bool,
  pub css_height_explicit: bool,
  pub css_aspect_ratio_explicit: bool,
}

impl Default for ComputedStyle {
  fn default() -> Self {
    Self {
      display: DisplayMode::Block,
      display_none: false,
      visibility_hidden: false,
      opacity_zero: false,
      opacity: 1.0,
      is_sr_only: false,
      color: Rgba::BLACK,
      background_color: Rgba::TRANSPARENT,
      has_bg_image: false,
      text_decoration_underline: false,
      text_decoration_other: false,
      has_border_bottom: false,
      has_border_top: false,
      has_outline: false,
      font_size_px: 16.0,
      font_weight: 400,
      font_style_italic: false,
      font_family_id: 0,
      line_height_px: None,
      line_height_mult: None,
      explicit_width_px: None,
      explicit_height_px: None,
      min_width_px: None,
      min_height_px: None,
      padding_top: 0.0,
      padding_right: 0.0,
      padding_bottom: 0.0,
      padding_left: 0.0,
      padding_x_px: 0.0,
      padding_y_px: 0.0,
      border_top_px: 0.0,
      border_right_px: 0.0,
      border_bottom_px: 0.0,
      border_left_px: 0.0,
      margin_top: 0.0,
      margin_right: 0.0,
      margin_bottom: 0.0,
      margin_left: 0.0,
      gap_px: 0.0,
      row_gap_px: 0.0,
      col_gap_px: 0.0,
      flex_column: false,
      flex_wrap: false,
      grid_horizontal: false,
      aspect_ratio: None,
      object_fit_non_fill: false,
      overflow_hidden: false,
      clip_zero: false,
      is_out_of_flow: false,
      is_fixed: false,
      is_inline_level: false,
      width_pct: None,
      height_pct: None,
      max_width_px: None,
      max_height_px: None,
      max_width_pct: None,
      max_height_pct: None,
      width_auto: false,
      height_auto: false,
      margin_left_auto: false,
      margin_right_auto: false,
      flex_grow: 0.0,
      flex_shrink: None,
      justify_content: None,
      has_inset_zero: false,
      has_pseudo_content: false,
      is_icon_font: false,
      pointer_events_none: false,
      image_rendering_pixelated: false,
      css_width_explicit: false,
      css_height_explicit: false,
      css_aspect_ratio_explicit: false,
    }
  }
}

impl ComputedStyle {
  /// Screen-reader visibility: `display:none` or `visibility:hidden` (NOT `opacity:0` or `.sr-only`!).
  pub fn is_a11y_hidden(&self) -> bool {
    self.display_none || self.visibility_hidden
  }

  /// On-screen visual visibility (used by `color-contrast` and layout): also skips `opacity:0` and `.sr-only`.
  pub fn is_visually_hidden(&self) -> bool {
    self.display_none || self.visibility_hidden || self.opacity_zero || self.is_sr_only
  }

  /// Exact axe-core WCAG 2.1 large text pt rounding (`(px * 72).ceil() / 96`: >= 18pt, or >= 14pt bold).
  pub fn is_large_text(&self) -> bool {
    let pt = (self.font_size_px * 72.0).ceil() / 96.0;
    (self.font_weight >= 700 && pt >= 14.0) || pt >= 18.0
  }
}

#[derive(Debug, Clone)]
pub struct UnusedCssEntry {
  pub url: String,
  pub total_bytes: usize,
  pub wasted_bytes: usize,
  pub wasted_percent: f64,
}

#[derive(Debug, Clone, Default)]
pub struct StyleEngine {
  pub styles: Vec<ComputedStyle>,
  pub font_faces: Vec<FontFaceRule>,
  pub effective_bg: Vec<Rgba>,
  pub has_uncertain_bg: Vec<bool>,
  /// Unminified stylesheets: `(label, transfer_bytes, wasted_bytes, wasted_pct)`.
  pub unminified_css: Vec<(String, usize, usize, f64)>,
  /// Unused CSS breakdown per stylesheet (`wasted_bytes > 10_240`).
  pub unused_css: Vec<UnusedCssEntry>,
  /// `@import` dependencies: `(parent_sheet_url, imported_url)`.
  pub css_imports: Vec<(String, String)>,
  /// Lowercased font families actually referenced on rendered text-bearing elements.
  pub used_font_families: HashSet<String>,
  pub has_ascii_text: bool,
  pub used_non_ascii_chars: HashSet<u32>,
  #[cfg(feature = "css-cache")]
  pub cache_warnings: Vec<String>,
  pub enabled: bool,
}

impl StyleEngine {
  pub fn empty(node_count: usize) -> Self {
    Self {
      styles: vec![ComputedStyle::default(); node_count],
      font_faces: Vec::new(),
      effective_bg: vec![Rgba::WHITE; node_count],
      has_uncertain_bg: vec![false; node_count],
      unminified_css: Vec::new(),
      unused_css: Vec::new(),
      css_imports: Vec::new(),
      used_font_families: HashSet::new(),
      has_ascii_text: false,
      used_non_ascii_chars: HashSet::new(),
      #[cfg(feature = "css-cache")]
      cache_warnings: Vec::new(),
      enabled: false,
    }
  }

  /// Screen-reader hidden check (does NOT hide `opacity:0` or `.sr-only`).
  pub fn is_hidden(&self, id: NodeId) -> bool {
    self.enabled && self.styles.get(id).is_some_and(|s| s.is_a11y_hidden())
  }

  /// Visual hidden check (hides `opacity:0` and `.sr-only` too).
  pub fn is_visually_hidden(&self, id: NodeId) -> bool {
    self.enabled && self.styles.get(id).is_some_and(|s| s.is_visually_hidden())
  }

  /// Subtree-pruning visual hidden check (`display:none`, `opacity:0`, `.sr-only`).
  /// Excludes `visibility:hidden` because a descendant can override `visibility:visible`.
  pub fn is_subtree_visually_hidden(&self, id: NodeId) -> bool {
    self.enabled
      && self
        .styles
        .get(id)
        .is_some_and(|s| s.display_none || s.opacity_zero || s.is_sr_only)
  }

  pub fn is_visibility_hidden(&self, id: NodeId) -> bool {
    self.enabled && self.styles.get(id).is_some_and(|s| s.visibility_hidden)
  }

  pub fn is_icon_font(&self, id: NodeId) -> bool {
    self.enabled && self.styles.get(id).is_some_and(|s| s.is_icon_font)
  }
}

pub struct CssOptions<'a> {
  pub enabled: bool,
  pub viewport_width_px: f64,
  pub viewport_height_px: f64,
  pub synthetic_root_class: Option<&'a str>,
  pub dark_mode_emulated: bool,
  pub has_theme_toggle_script: bool,
  pub html_compression_ratio: f64,
}

fn parse_mq_length_px(s: &str) -> Option<f64> {
  let t = s.trim();
  if let Some(v) = t.strip_suffix("px") {
    v.trim().parse::<f64>().ok()
  } else if let Some(v) = t.strip_suffix("rem").or_else(|| t.strip_suffix("em")) {
    Some(v.trim().parse::<f64>().ok()? * 16.0)
  } else if let Some(v) = t.strip_suffix("pt") {
    Some(v.trim().parse::<f64>().ok()? * 1.3333333)
  } else if t == "0" {
    Some(0.0)
  } else {
    None
  }
}

/// Media Queries Level 4 evaluator: supports `(width >= 48rem)`, `(width < 48rem)`,
/// `(min-width: 768px)`, `(max-width: 767px)`, `not all and (...)`, and `prefers-color-scheme`.
pub fn eval_media_query(raw: &str, vw: f64, dark_mode: bool) -> bool {
  let q = raw.trim().to_ascii_lowercase();
  if q.is_empty() || q == "all" || q == "screen" {
    return true;
  }
  for branch in q.split(',') {
    if eval_single_mq(branch.trim(), vw, dark_mode) {
      return true;
    }
  }
  false
}

fn eval_single_mq(mut q: &str, vw: f64, dark_mode: bool) -> bool {
  if q.is_empty() || q == "all" || q == "screen" {
    return true;
  }
  let negated = if let Some(rest) = q.strip_prefix("not ") {
    q = rest.trim();
    true
  } else {
    false
  };

  let mut result = true;
  if q.contains("print") && !q.contains("screen") {
    result = false;
  }
  if result && (q.contains("prefers-color-scheme: dark") || q.contains("prefers-color-scheme:dark")) {
    result = dark_mode;
  }
  if result && (q.contains("prefers-color-scheme: light") || q.contains("prefers-color-scheme:light")) {
    result = !dark_mode;
  }

  let mut rest = q;
  while result {
    let Some(open) = rest.find('(') else { break };
    let after = &rest[open + 1..];
    let Some(close) = after.find(')') else { break };
    let cond = after[..close].trim();
    rest = &after[close + 1..];

    if let Some(val) = cond.strip_prefix("min-width:") {
      if let Some(px) = parse_mq_length_px(val)
        && vw < px {
          result = false;
        }
    } else if let Some(val) = cond.strip_prefix("max-width:") {
      if let Some(px) = parse_mq_length_px(val)
        && vw > px {
          result = false;
        }
    } else if let Some((lhs, rhs)) = cond.split_once(">=") {
      if lhs.trim() == "width"
        && let Some(px) = parse_mq_length_px(rhs)
          && vw < px {
            result = false;
          }
    } else if let Some((lhs, rhs)) = cond.split_once("<=") {
      if lhs.trim() == "width"
        && let Some(px) = parse_mq_length_px(rhs)
          && vw > px {
            result = false;
          }
    } else if let Some((lhs, rhs)) = cond.split_once('<') {
      if lhs.trim() == "width"
        && let Some(px) = parse_mq_length_px(rhs)
          && vw >= px {
            result = false;
          }
    } else if let Some((lhs, rhs)) = cond.split_once('>')
      && lhs.trim() == "width"
        && let Some(px) = parse_mq_length_px(rhs)
          && vw <= px {
            result = false;
          }
  }

  if negated { !result } else { result }
}

/// Maximum CSS bytes parsed from any single stylesheet (protects 128 MiB Workers).
pub const MAX_CSS_BYTES_PER_SHEET: usize = 1024 * 1024;

/// Maximum cumulative CSS bytes parsed across all inline + external stylesheets per page.
pub const MAX_TOTAL_CSS_BYTES: usize = 2 * 1024 * 1024;

/// Returns the uncapped raw byte length of a stylesheet input, falling back to the parsed CSS
/// cache when the caller passed a `content_hash` with empty `content`.
pub(crate) fn stylesheet_raw_len(sheet: &StylesheetInput) -> usize {
  if !sheet.content.is_empty() {
    return sheet.content.len();
  }
  #[cfg(feature = "css-cache")]
  if let Some(hash) = sheet.content_hash.as_deref()
    && let Some(raw_bytes) = cache::get_raw_bytes(hash)
  {
    return raw_bytes;
  }
  0
}

#[cfg(not(feature = "css"))]
pub fn compute_styles(
  doc: &Document,
  _external_css: &[(&str, &str, usize)],
  _opts: &CssOptions<'_>,
) -> StyleEngine {
  StyleEngine::empty(doc.nodes.len())
}

#[cfg(feature = "css")]
pub fn compute_styles(
  doc: &Document,
  external_css: &[(&str, &str, usize)],
  opts: &CssOptions<'_>,
) -> StyleEngine {
  if !opts.enabled {
    return StyleEngine::empty(doc.nodes.len());
  }
  engine::compute_styles_from_inputs(doc, external_css, opts)
}

#[cfg(not(feature = "css"))]
pub(crate) fn compute_page_styles(
  doc: &Document,
  _external_css: &[StylesheetInput],
  _page_url: &str,
  _opts: &CssOptions<'_>,
) -> StyleEngine {
  StyleEngine::empty(doc.nodes.len())
}

#[cfg(feature = "css")]
pub(crate) fn compute_page_styles(
  doc: &Document,
  external_css: &[StylesheetInput],
  page_url: &str,
  opts: &CssOptions<'_>,
) -> StyleEngine {
  if !opts.enabled {
    return StyleEngine::empty(doc.nodes.len());
  }
  engine::compute_page_styles_impl(doc, external_css, page_url, opts)
}

#[cfg(feature = "css")]
mod engine {
  use super::*;
  use crate::html::url::resolve_stylesheet_url;
  use cssparser::{
    AtRuleParser, CowRcStr, DeclarationParser, ParseError, Parser, ParserInput,
    QualifiedRuleParser, RuleBodyItemParser, RuleBodyParser, StyleSheetParser, ToCss,
  };
  use precomputed_hash::PrecomputedHash;
  use selectors::attr::{AttrSelectorOperation, CaseSensitivity, NamespaceConstraint};
  use selectors::context::{
    MatchingContext, MatchingForInvalidation, MatchingMode, NeedsSelectorFlags, QuirksMode,
    SelectorCaches,
  };
  use selectors::matching::matches_selector;
  use selectors::parser::{
    Component, NonTSPseudoClass, ParseRelative, Parser as SelParser, PseudoElement, SelectorImpl,
    SelectorList, SelectorParseErrorKind,
  };
  use selectors::{Element, OpaqueElement};
  use std::borrow::{Borrow, Cow};
  use std::collections::VecDeque;
  use std::fmt;

  #[derive(Clone, Debug, Default, Eq, PartialEq, Hash)]
  pub struct CssIdent {
    pub text: String,
    pub hash: u32,
  }

  impl CssIdent {
    fn new(s: &str) -> Self {
      let mut h: u32 = 2166136261;
      for b in s.bytes() {
        h ^= b as u32;
        h = h.wrapping_mul(16777619);
      }
      Self {
        text: s.to_string(),
        hash: h,
      }
    }
  }

  impl PrecomputedHash for CssIdent {
    #[inline(always)]
    fn precomputed_hash(&self) -> u32 {
      self.hash
    }
  }
  impl ToCss for CssIdent {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
      dest.write_str(&self.text)
    }
  }
  impl<'a> From<&'a str> for CssIdent {
    fn from(s: &'a str) -> Self {
      Self::new(s)
    }
  }
  impl Borrow<str> for CssIdent {
    fn borrow(&self) -> &str {
      &self.text
    }
  }
  impl AsRef<str> for CssIdent {
    fn as_ref(&self) -> &str {
      &self.text
    }
  }

  #[derive(Clone, Debug, Eq, PartialEq)]
  pub enum SimplePseudo {
    Root,
    Link,
    AnyLink,
    Disabled,
    Enabled,
    Checked,
    Empty,
    Other,
  }
  impl ToCss for SimplePseudo {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
      dest.write_str(":other")
    }
  }
  impl NonTSPseudoClass for SimplePseudo {
    type Impl = DomSelectorImpl;
    fn is_active_or_hover(&self) -> bool {
      false
    }
    fn is_user_action_state(&self) -> bool {
      false
    }
  }

  #[derive(Clone, Debug, Eq, PartialEq)]
  pub struct SimplePseudoElem;
  impl ToCss for SimplePseudoElem {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
      dest.write_str("::other")
    }
  }
  impl PseudoElement for SimplePseudoElem {
    type Impl = DomSelectorImpl;
  }

  #[derive(Clone, Debug, Eq, PartialEq)]
  pub struct DomSelectorImpl;
  impl SelectorImpl for DomSelectorImpl {
    type ExtraMatchingData<'a> = ();
    type AttrValue = CssIdent;
    type Identifier = CssIdent;
    type LocalName = CssIdent;
    type NamespaceUrl = CssIdent;
    type NamespacePrefix = CssIdent;
    type BorrowedNamespaceUrl = str;
    type BorrowedLocalName = str;
    type NonTSPseudoClass = SimplePseudo;
    type PseudoElement = SimplePseudoElem;
  }

  struct DomSelParser;
  impl<'i> SelParser<'i> for DomSelParser {
    type Impl = DomSelectorImpl;
    type Error = SelectorParseErrorKind<'i>;

    fn parse_is_and_where(&self) -> bool {
      true
    }

    fn parse_has(&self) -> bool {
      true
    }

    fn parse_non_ts_pseudo_class(
      &self,
      _location: cssparser::SourceLocation,
      name: CowRcStr<'i>,
    ) -> Result<SimplePseudo, ParseError<'i, Self::Error>> {
      let lower = name.to_ascii_lowercase();
      Ok(match lower.as_str() {
        "root" => SimplePseudo::Root,
        "link" => SimplePseudo::Link,
        "any-link" => SimplePseudo::AnyLink,
        "disabled" => SimplePseudo::Disabled,
        "enabled" => SimplePseudo::Enabled,
        "checked" => SimplePseudo::Checked,
        "empty" => SimplePseudo::Empty,
        _ => SimplePseudo::Other,
      })
    }

    fn parse_pseudo_element(
      &self,
      _location: cssparser::SourceLocation,
      _name: CowRcStr<'i>,
    ) -> Result<SimplePseudoElem, ParseError<'i, Self::Error>> {
      Ok(SimplePseudoElem)
    }
  }

  #[derive(Clone, Copy)]
  struct DomElRef<'a> {
    doc: &'a Document,
    id: NodeId,
    synthetic_root_class: Option<&'a str>,
  }

  impl<'a> fmt::Debug for DomElRef<'a> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
      write!(f, "Node({})", self.id)
    }
  }

  impl<'a> Element for DomElRef<'a> {
    type Impl = DomSelectorImpl;

    fn opaque(&self) -> OpaqueElement {
      OpaqueElement::new(&self.doc.nodes[self.id])
    }

    fn parent_element(&self) -> Option<Self> {
      let p = self.doc.nodes[self.id].parent?;
      self.doc.element(p)?;
      Some(Self {
        doc: self.doc,
        id: p,
        synthetic_root_class: self.synthetic_root_class,
      })
    }

    fn parent_node_is_shadow_root(&self) -> bool {
      false
    }

    fn containing_shadow_host(&self) -> Option<Self> {
      None
    }

    fn is_pseudo_element(&self) -> bool {
      false
    }

    fn prev_sibling_element(&self) -> Option<Self> {
      let mut cur = self.doc.nodes[self.id].prev_sibling;
      while let Some(id) = cur {
        if self.doc.element(id).is_some() {
          return Some(Self {
            doc: self.doc,
            id,
            synthetic_root_class: self.synthetic_root_class,
          });
        }
        cur = self.doc.nodes[id].prev_sibling;
      }
      None
    }

    fn next_sibling_element(&self) -> Option<Self> {
      let mut cur = self.doc.nodes[self.id].next_sibling;
      while let Some(id) = cur {
        if self.doc.element(id).is_some() {
          return Some(Self {
            doc: self.doc,
            id,
            synthetic_root_class: self.synthetic_root_class,
          });
        }
        cur = self.doc.nodes[id].next_sibling;
      }
      None
    }

    fn first_element_child(&self) -> Option<Self> {
      for c in self.doc.children(self.id) {
        if self.doc.element(c).is_some() {
          return Some(Self {
            doc: self.doc,
            id: c,
            synthetic_root_class: self.synthetic_root_class,
          });
        }
      }
      None
    }

    fn is_html_element_in_html_document(&self) -> bool {
      true
    }

    fn has_local_name(&self, local_name: &str) -> bool {
      self
        .doc
        .element(self.id)
        .is_some_and(|e| e.tag.eq_ignore_ascii_case(local_name))
    }

    fn has_namespace(&self, _ns: &str) -> bool {
      true
    }

    fn is_same_type(&self, other: &Self) -> bool {
      match (self.doc.element(self.id), other.doc.element(other.id)) {
        (Some(a), Some(b)) => a.tag == b.tag,
        _ => false,
      }
    }

    fn attr_matches(
      &self,
      _ns: &NamespaceConstraint<&CssIdent>,
      local_name: &CssIdent,
      operation: &AttrSelectorOperation<&CssIdent>,
    ) -> bool {
      let Some(el) = self.doc.element(self.id) else {
        return false;
      };
      let Some(val) = el.attr(&local_name.text) else {
        return false;
      };
      operation.eval_str(val)
    }

    fn match_non_ts_pseudo_class(
      &self,
      pc: &SimplePseudo,
      _context: &mut MatchingContext<Self::Impl>,
    ) -> bool {
      let Some(el) = self.doc.element(self.id) else {
        return false;
      };
      match pc {
        SimplePseudo::Root => el.tag == "html",
        SimplePseudo::Link | SimplePseudo::AnyLink => {
          (el.tag == "a" || el.tag == "area") && el.has_attr("href")
        }
        SimplePseudo::Disabled => el.has_attr("disabled"),
        SimplePseudo::Enabled => !el.has_attr("disabled"),
        SimplePseudo::Checked => el.has_attr("checked"),
        SimplePseudo::Empty => self.doc.nodes[self.id].first_child.is_none(),
        SimplePseudo::Other => false,
      }
    }

    fn match_pseudo_element(
      &self,
      _pe: &SimplePseudoElem,
      _context: &mut MatchingContext<Self::Impl>,
    ) -> bool {
      false
    }

    fn apply_selector_flags(&self, _flags: selectors::matching::ElementSelectorFlags) {}

    fn is_link(&self) -> bool {
      self
        .doc
        .element(self.id)
        .is_some_and(|e| (e.tag == "a" || e.tag == "area") && e.has_attr("href"))
    }

    fn is_html_slot_element(&self) -> bool {
      false
    }

    fn has_id(&self, id: &CssIdent, case_sensitivity: CaseSensitivity) -> bool {
      self
        .doc
        .element(self.id)
        .and_then(|e| e.id())
        .is_some_and(|v| case_sensitivity.eq(v.as_bytes(), id.text.as_bytes()))
    }

    fn has_class(&self, name: &CssIdent, case_sensitivity: CaseSensitivity) -> bool {
      let Some(el) = self.doc.element(self.id) else {
        return false;
      };
      if el.tag == "html"
        && let Some(synth) = self.synthetic_root_class
          && case_sensitivity.eq(synth.as_bytes(), name.text.as_bytes()) {
            return true;
          }
      el.classes()
        .any(|c| case_sensitivity.eq(c.as_bytes(), name.text.as_bytes()))
    }

    fn has_custom_state(&self, _name: &CssIdent) -> bool {
      false
    }

    fn imported_part(&self, _name: &CssIdent) -> Option<CssIdent> {
      None
    }

    fn is_part(&self, _name: &CssIdent) -> bool {
      false
    }

    fn is_empty(&self) -> bool {
      self.doc.nodes[self.id].first_child.is_none()
    }

    fn is_root(&self) -> bool {
      self.doc.element(self.id).is_some_and(|e| e.tag == "html")
    }

    fn add_element_unique_hashes(&self, _filter: &mut selectors::bloom::BloomFilter) -> bool {
      false
    }
  }

  #[derive(Clone, Copy, PartialEq, Eq)]
  enum PropId {
    Display,
    Visibility,
    Opacity,
    Color,
    Background,
    BackgroundColor,
    BackgroundImage,
    TextDecoration,
    Border,
    BorderWidth,
    BorderTop,
    BorderRight,
    BorderBottom,
    BorderLeft,
    Outline,
    FontSize,
    FontWeight,
    FontStyle,
    LineHeight,
    Width,
    Height,
    MinWidth,
    MinHeight,
    MaxWidth,
    MaxHeight,
    Padding,
    PaddingTop,
    PaddingBottom,
    PaddingLeft,
    PaddingRight,
    PaddingInline,
    PaddingBlock,
    Margin,
    MarginTop,
    MarginBottom,
    MarginLeft,
    MarginRight,
    MarginInline,
    MarginBlock,
    Gap,
    RowGap,
    ColumnGap,
    Flex,
    FlexDirection,
    FlexWrap,
    FlexGrow,
    FlexShrink,
    JustifyContent,
    GridTemplateColumns,
    GridAutoFlow,
    AspectRatio,
    ObjectFit,
    Overflow,
    Clip,
    ClipPath,
    Position,
    Inset,
    PointerEvents,
    ImageRendering,
    Font,
    FontFamily,
    FontDisplay,
    Src,
    UnicodeRange,
  }

  #[derive(Clone)]
  enum PropKey {
    Std(PropId),
    Custom(String),
  }

  #[derive(Clone)]
  struct Decl {
    prop: PropKey,
    val: String,
    important: bool,
  }

  #[cfg(not(feature = "css-cache"))]
  struct StyleRule {
    selectors: SelectorList<DomSelectorImpl>,
    decls: Vec<Decl>,
    order: usize,
    layer_rank: u16,
    sheet_idx: u16,
    rule_bytes: u32,
  }

  #[cfg(not(feature = "css-cache"))]
  struct SimpleClassRule {
    class_name: String,
    decls: Vec<Decl>,
    order: usize,
    layer_rank: u16,
  }

  #[cfg(not(feature = "css-cache"))]
  enum ParsedRule {
    Style(StyleRule),
    SimpleClass(SimpleClassRule),
    FontFace(FontFaceRule),
    Nested(Vec<ParsedRule>),
    Skipped,
  }

  struct LayerTracker {
    order: Vec<String>,
  }

  impl LayerTracker {
    fn new() -> Self {
      Self { order: Vec::new() }
    }
    fn rank(&mut self, name: &str) -> u16 {
      let trimmed = name.trim();
      if trimmed.is_empty() {
        return u16::MAX - 1;
      }
      if let Some(pos) = self.order.iter().position(|n| n == trimmed) {
        return pos as u16;
      }
      let idx = self.order.len().min((u16::MAX - 2) as usize) as u16;
      self.order.push(trimmed.to_string());
      idx
    }
  }

  #[cfg(not(feature = "css-cache"))]
  enum SelPrelude {
    SimpleClass(String, usize),
    Full(SelectorList<DomSelectorImpl>, usize),
    SkipUsed(usize, Option<String>),
    SkipUnused(usize),
  }

  #[cfg(not(feature = "css-cache"))]
  struct TopParser<'a> {
    order: &'a mut usize,
    layers: &'a mut LayerTracker,
    current_layer_rank: u16,
    viewport_width_px: f64,
    dark_mode: bool,
    dom_classes: &'a HashSet<&'a str>,
    dom_tags: &'a HashSet<&'a str>,
    dom_ids: &'a HashSet<&'a str>,
    dom_attrs: &'a HashSet<&'a str>,
    sheet_idx: u16,
    sheet_label: &'a str,
    sheet_total_bytes: &'a mut usize,
    sheet_used_bytes: &'a mut usize,
    css_imports: &'a mut Vec<(String, String)>,
    pending_layer_blocks: &'a mut Vec<(u16, usize, usize, usize)>,
    pseudo_content_classes: &'a mut HashSet<String>,
    in_inactive_media: bool,
  }

  fn selector_list_possibly_matches(
    list: &SelectorList<DomSelectorImpl>,
    dom_classes: &HashSet<&str>,
    dom_tags: &HashSet<&str>,
    dom_ids: &HashSet<&str>,
    dom_attrs: &HashSet<&str>,
  ) -> bool {
    for sel in list.slice() {
      let mut ok = true;
      for comp in sel.iter_raw_match_order() {
        match comp {
          Component::NonTSPseudoClass(SimplePseudo::Other) | Component::PseudoElement(_) => {
            ok = false;
            break;
          }
          Component::Class(c)
            if !dom_classes.contains(c.text.as_str()) => {
              ok = false;
              break;
            }
          Component::ID(id)
            if !dom_ids.contains(id.text.as_str()) => {
              ok = false;
              break;
            }
          Component::LocalName(ln)
            if !dom_tags.contains(ln.name.text.as_str()) => {
              ok = false;
              break;
            }
          Component::AttributeInNoNamespace { local_name, .. }
          | Component::AttributeInNoNamespaceExists { local_name, .. }
            if !dom_attrs.contains(local_name.text.as_str()) => {
              ok = false;
              break;
            }
          _ => {}
        }
      }
      if ok {
        return true;
      }
    }
    false
  }

  #[cfg(not(feature = "css-cache"))]
  impl<'i, 'a> QualifiedRuleParser<'i> for TopParser<'a> {
    type Prelude = SelPrelude;
    type QualifiedRule = ParsedRule;
    type Error = ();

    fn parse_prelude<'t>(
      &mut self,
      input: &mut Parser<'i, 't>,
    ) -> Result<Self::Prelude, ParseError<'i, Self::Error>> {
      let start_byte = input.position().byte_index();
      if self.in_inactive_media {
        let _ = collect_raw(input);
        return Ok(SelPrelude::SkipUnused(start_byte));
      }
      let state = input.state();
      // Fast-path check for single `.class` selector (80-90% of Tailwind rules!)
      if let Some(cls) = try_parse_single_class_selector(input) {
        if !self.dom_classes.contains(cls.as_str()) {
          return Ok(SelPrelude::SkipUnused(start_byte));
        }
        return Ok(SelPrelude::SimpleClass(cls, start_byte));
      }
      // Reset and check if raw selector is interactive or pseudo-element only
      input.reset(&state);
      let raw_sel = collect_raw(input);
      let trimmed = raw_sel.trim();
      if !trimmed.contains(',') && !trimmed.contains(":not(") {
        if trimmed.contains(":hover")
          || trimmed.contains(":focus")
          || trimmed.contains(":active")
          || trimmed.contains("::placeholder")
          || trimmed.contains("::selection")
        {
          return Ok(SelPrelude::SkipUnused(start_byte));
        }
        if trimmed.contains("::before") || trimmed.contains("::after") || trimmed.contains("::marker") {
          let base = trimmed.split("::").next().unwrap_or("").trim();
          if let Some(dot) = base.rfind('.') {
            let cls_tok = base[dot + 1..]
              .split(|c: char| c.is_ascii_whitespace() || matches!(c, ':' | '[' | '>' | '+' | '~'))
              .next()
              .unwrap_or("")
              .replace('\\', "");
            if !cls_tok.is_empty() && self.dom_classes.contains(cls_tok.as_str()) {
              return Ok(SelPrelude::SkipUsed(start_byte, Some(cls_tok)));
            }
            return Ok(SelPrelude::SkipUnused(start_byte));
          }
          let tag_tok = base
            .split(|c: char| c.is_ascii_whitespace() || matches!(c, '>' | '+' | '~'))
            .next_back()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
          let used = tag_tok.is_empty() || tag_tok == "*" || self.dom_tags.contains(tag_tok.as_str());
          return Ok(if used {
            SelPrelude::SkipUsed(start_byte, None)
          } else {
            SelPrelude::SkipUnused(start_byte)
          });
        }
      }

      let mut pi = ParserInput::new(trimmed);
      let mut sp = Parser::new(&mut pi);
      SelectorList::parse(&DomSelParser, &mut sp, ParseRelative::No)
        .map(|list| SelPrelude::Full(list, start_byte))
        .map_err(|_| state.source_location().new_custom_error(()))
    }

    fn parse_block<'t>(
      &mut self,
      prelude: Self::Prelude,
      _start: &cssparser::ParserState,
      input: &mut Parser<'i, 't>,
    ) -> Result<Self::QualifiedRule, ParseError<'i, Self::Error>> {
      match prelude {
        SelPrelude::SkipUnused(start_byte) => {
          while input.next_including_whitespace_and_comments().is_ok() {}
          let len = input.position().byte_index().saturating_sub(start_byte) + 1;
          *self.sheet_total_bytes += len;
          Ok(ParsedRule::Skipped)
        }
        SelPrelude::SkipUsed(start_byte, cls_opt) => {
          let raw_block = collect_raw(input);
          let len = input.position().byte_index().saturating_sub(start_byte) + 1;
          *self.sheet_total_bytes += len;
          *self.sheet_used_bytes += len;
          if let Some(cls) = cls_opt {
            // Detect active `::before`/`::after` icon fonts (`content: "\e..."`)
            if let Some(ci) = raw_block.to_ascii_lowercase().find("content:") {
              let val = raw_block[ci + 8..].split(';').next().unwrap_or("").trim();
              if !val.is_empty()
                && !matches!(val, "none" | "normal" | "\"\"" | "''" | "\" \"" | "' '")
              {
                self.pseudo_content_classes.insert(cls);
              }
            }
          }
          Ok(ParsedRule::Skipped)
        }
        SelPrelude::SimpleClass(cls, start_byte) => {
          let decls = parse_declarations(input);
          let len = input.position().byte_index().saturating_sub(start_byte) + 1;
          *self.sheet_total_bytes += len;
          *self.sheet_used_bytes += len;
          if decls.is_empty() {
            return Ok(ParsedRule::Skipped);
          }
          let ord = *self.order;
          *self.order += 1;
          Ok(ParsedRule::SimpleClass(SimpleClassRule {
            class_name: cls,
            decls,
            order: ord,
            layer_rank: self.current_layer_rank,
          }))
        }
        SelPrelude::Full(list, start_byte) => {
          let decls = parse_declarations(input);
          let len = input.position().byte_index().saturating_sub(start_byte) + 1;
          *self.sheet_total_bytes += len;
          if decls.is_empty() {
            if selector_list_possibly_matches(
              &list,
              self.dom_classes,
              self.dom_tags,
              self.dom_ids,
              self.dom_attrs,
            ) {
              *self.sheet_used_bytes += len;
            }
            return Ok(ParsedRule::Skipped);
          }
          let ord = *self.order;
          *self.order += 1;
          Ok(ParsedRule::Style(StyleRule {
            selectors: list,
            decls,
            order: ord,
            layer_rank: self.current_layer_rank,
            sheet_idx: self.sheet_idx,
            rule_bytes: len.min(u32::MAX as usize) as u32,
          }))
        }
      }
    }
  }

  /// Fast-path single `.class` selector (handles Tailwind escaped chars like `.text-slate-900\/80`, `.max-md\:hidden`).
  fn try_parse_single_class_selector(input: &mut Parser<'_, '_>) -> Option<String> {
    if input.expect_delim('.').is_err() {
      return None;
    }
    let ident = input.expect_ident_cloned().ok()?;
    if input.is_exhausted() {
      Some(ident.to_string())
    } else {
      None
    }
  }

  #[cfg(not(feature = "css-cache"))]
  enum AtPrelude {
    Media(bool),
    Layer(u16, usize),
    Supports,
    FontFace,
    Ignore,
  }

  #[cfg(not(feature = "css-cache"))]
  impl<'i, 'a> AtRuleParser<'i> for TopParser<'a> {
    type Prelude = AtPrelude;
    type AtRule = ParsedRule;
    type Error = ();

    fn parse_prelude<'t>(
      &mut self,
      name: CowRcStr<'i>,
      input: &mut Parser<'i, 't>,
    ) -> Result<Self::Prelude, ParseError<'i, Self::Error>> {
      let start_byte = input.position().byte_index();
      let lower = name.to_ascii_lowercase();
      let prelude_text = collect_raw(input);
      match lower.as_str() {
        "media" => {
          let matches = eval_media_query(&prelude_text, self.viewport_width_px, self.dark_mode);
          Ok(AtPrelude::Media(matches))
        }
        "layer" => {
          // Handle `@layer theme, base, components, utilities;` order declaration
          let trimmed = prelude_text.trim();
          if trimmed.contains(',') {
            for part in trimmed.split(',') {
              let _ = self.layers.rank(part);
            }
            Ok(AtPrelude::Ignore)
          } else {
            let rank = self.layers.rank(trimmed);
            Ok(AtPrelude::Layer(rank, start_byte))
          }
        }
        "supports" | "container" => Ok(AtPrelude::Supports),
        "font-face" => Ok(AtPrelude::FontFace),
        "import" => {
          // Extract `@import url("...")` or `@import "..."` for network-dependency-tree-insight
          let trimmed = prelude_text.trim();
          let raw_url = if let Some(rest) = trimmed.strip_prefix("url(") {
            rest.split(')').next().unwrap_or("").trim().trim_matches(|c| c == '"' || c == '\'')
          } else {
            trimmed
              .split_ascii_whitespace()
              .next()
              .unwrap_or("")
              .trim_matches(|c| c == '"' || c == '\'')
          };
          if !raw_url.is_empty() && !raw_url.starts_with("data:") {
            self.css_imports.push((self.sheet_label.to_string(), raw_url.to_string()));
          }
          Ok(AtPrelude::Ignore)
        }
        _ => Ok(AtPrelude::Ignore),
      }
    }

    fn rule_without_block(
      &mut self,
      _prelude: Self::Prelude,
      _start: &cssparser::ParserState,
    ) -> Result<Self::AtRule, ()> {
      Ok(ParsedRule::Skipped)
    }

    fn parse_block<'t>(
      &mut self,
      prelude: Self::Prelude,
      _start: &cssparser::ParserState,
      input: &mut Parser<'i, 't>,
    ) -> Result<Self::AtRule, ParseError<'i, Self::Error>> {
      match prelude {
        AtPrelude::Media(active) => {
          let mut nested = Vec::new();
          let mut inner_parser = TopParser {
            order: self.order,
            layers: self.layers,
            current_layer_rank: self.current_layer_rank,
            viewport_width_px: self.viewport_width_px,
            dark_mode: self.dark_mode,
            dom_classes: self.dom_classes,
            dom_tags: self.dom_tags,
            dom_ids: self.dom_ids,
            dom_attrs: self.dom_attrs,
            sheet_idx: self.sheet_idx,
            sheet_label: self.sheet_label,
            sheet_total_bytes: self.sheet_total_bytes,
            sheet_used_bytes: self.sheet_used_bytes,
            css_imports: self.css_imports,
            pending_layer_blocks: self.pending_layer_blocks,
            pseudo_content_classes: self.pseudo_content_classes,
            in_inactive_media: self.in_inactive_media || !active,
          };
          let iter = StyleSheetParser::new(input, &mut inner_parser);
          for r in iter.flatten() {
            nested.push(r);
          }
          Ok(if active { ParsedRule::Nested(nested) } else { ParsedRule::Skipped })
        }
        AtPrelude::Supports => {
          let mut nested = Vec::new();
          let mut inner_parser = TopParser {
            order: self.order,
            layers: self.layers,
            current_layer_rank: self.current_layer_rank,
            viewport_width_px: self.viewport_width_px,
            dark_mode: self.dark_mode,
            dom_classes: self.dom_classes,
            dom_tags: self.dom_tags,
            dom_ids: self.dom_ids,
            dom_attrs: self.dom_attrs,
            sheet_idx: self.sheet_idx,
            sheet_label: self.sheet_label,
            sheet_total_bytes: self.sheet_total_bytes,
            sheet_used_bytes: self.sheet_used_bytes,
            css_imports: self.css_imports,
            pending_layer_blocks: self.pending_layer_blocks,
            pseudo_content_classes: self.pseudo_content_classes,
            in_inactive_media: self.in_inactive_media,
          };
          let iter = StyleSheetParser::new(input, &mut inner_parser);
          for r in iter.flatten() {
            nested.push(r);
          }
          Ok(ParsedRule::Nested(nested))
        }
        AtPrelude::Layer(rank, start_byte) => {
          let used_before = *self.sheet_used_bytes;
          let order_before = *self.order;
          let mut nested = Vec::new();
          let mut inner_parser = TopParser {
            order: self.order,
            layers: self.layers,
            current_layer_rank: rank,
            viewport_width_px: self.viewport_width_px,
            dark_mode: self.dark_mode,
            dom_classes: self.dom_classes,
            dom_tags: self.dom_tags,
            dom_ids: self.dom_ids,
            dom_attrs: self.dom_attrs,
            sheet_idx: self.sheet_idx,
            sheet_label: self.sheet_label,
            sheet_total_bytes: self.sheet_total_bytes,
            sheet_used_bytes: self.sheet_used_bytes,
            css_imports: self.css_imports,
            pending_layer_blocks: self.pending_layer_blocks,
            pseudo_content_classes: self.pseudo_content_classes,
            in_inactive_media: self.in_inactive_media,
          };
          let iter = StyleSheetParser::new(input, &mut inner_parser);
          for r in iter.flatten() {
            nested.push(r);
          }
          // Mirror Chromium Blink `CSS.stopRuleUsageTracking`: an active `@layer` block credits its range
          let block_bytes = input.position().byte_index().saturating_sub(start_byte) + 1;
          if !self.in_inactive_media {
            if *self.sheet_used_bytes > used_before {
              *self.sheet_used_bytes += block_bytes;
            } else if *self.order > order_before {
              self
                .pending_layer_blocks
                .push((self.sheet_idx, block_bytes, order_before, *self.order));
            }
          }
          Ok(ParsedRule::Nested(nested))
        }
        AtPrelude::FontFace => {
          let decls = parse_declarations(input);
          let mut family = String::new();
          let mut display = None;
          let mut src = None;
          let mut unicode_range = None;
          for d in decls {
            match d.prop {
              PropKey::Std(PropId::FontFamily) => {
                family = d.val.trim_matches(|c| c == '"' || c == '\'').to_string()
              }
              PropKey::Std(PropId::FontDisplay) => display = Some(d.val.trim().to_ascii_lowercase()),
              PropKey::Std(PropId::Src) => src = Some(d.val),
              PropKey::Std(PropId::UnicodeRange) => unicode_range = Some(d.val),
              _ => {}
            }
          }
          Ok(ParsedRule::FontFace(FontFaceRule {
            font_family: family,
            font_display: display,
            src,
            unicode_range,
          }))
        }
        _ => {
          while input.next_including_whitespace_and_comments().is_ok() {}
          Ok(ParsedRule::Skipped)
        }
      }
    }
  }

  struct DeclListParser;
  impl<'i> DeclarationParser<'i> for DeclListParser {
    type Declaration = Decl;
    type Error = ();

    fn parse_value<'t>(
      &mut self,
      name: CowRcStr<'i>,
      input: &mut Parser<'i, 't>,
      _declaration_start: &cssparser::ParserState,
    ) -> Result<Self::Declaration, ParseError<'i, Self::Error>> {
      // Fast-skip untracked declarations BEFORE collecting tokens (eliminates ~72% of CSS work!)
      let prop_key = match classify_prop(&name) {
        Some(k) => k,
        None => return Err(input.new_custom_error(())),
      };
      let mut raw = collect_raw(input);
      let important = if let Some(stripped) = strip_important(&raw) {
        raw = stripped.to_string();
        true
      } else {
        false
      };
      Ok(Decl {
        prop: prop_key,
        val: raw.trim().to_string(),
        important,
      })
    }
  }
  impl<'i> AtRuleParser<'i> for DeclListParser {
    type Prelude = ();
    type AtRule = Decl;
    type Error = ();
  }
  impl<'i> QualifiedRuleParser<'i> for DeclListParser {
    type Prelude = ();
    type QualifiedRule = Decl;
    type Error = ();
  }
  impl<'i> RuleBodyItemParser<'i, Decl, ()> for DeclListParser {
    fn parse_declarations(&self) -> bool {
      true
    }
    fn parse_qualified(&self) -> bool {
      false
    }
  }

  fn classify_prop(name: &str) -> Option<PropKey> {
    if name.starts_with("--") {
      if name.starts_with("--tw-") {
        if name.contains("color")
          || name.contains("bg")
          || name.contains("text")
          || name.contains("font")
          || name.contains("space")
          || name.contains("leading")
          || name.contains("size")
        {
          return Some(PropKey::Custom(name.to_string()));
        }
        return None;
      }
      return Some(PropKey::Custom(name.to_string()));
    }
    let std = if name.eq_ignore_ascii_case("display") {
      PropId::Display
    } else if name.eq_ignore_ascii_case("visibility") {
      PropId::Visibility
    } else if name.eq_ignore_ascii_case("opacity") {
      PropId::Opacity
    } else if name.eq_ignore_ascii_case("color") {
      PropId::Color
    } else if name.eq_ignore_ascii_case("background") {
      PropId::Background
    } else if name.eq_ignore_ascii_case("background-color") {
      PropId::BackgroundColor
    } else if name.eq_ignore_ascii_case("background-image")
      || name.eq_ignore_ascii_case("mask-image")
      || name.eq_ignore_ascii_case("-webkit-mask-image")
    {
      PropId::BackgroundImage
    } else if name.eq_ignore_ascii_case("text-decoration")
      || name.eq_ignore_ascii_case("text-decoration-line")
      || name.eq_ignore_ascii_case("text-decoration-style")
    {
      PropId::TextDecoration
    } else if name.eq_ignore_ascii_case("border-bottom")
      || name.eq_ignore_ascii_case("border-bottom-width")
    {
      PropId::BorderBottom
    } else if name.eq_ignore_ascii_case("border") {
      PropId::Border
    } else if name.eq_ignore_ascii_case("border-width") {
      PropId::BorderWidth
    } else if name.eq_ignore_ascii_case("border-top") || name.eq_ignore_ascii_case("border-top-width") {
      PropId::BorderTop
    } else if name.eq_ignore_ascii_case("border-right") || name.eq_ignore_ascii_case("border-right-width") {
      PropId::BorderRight
    } else if name.eq_ignore_ascii_case("border-left") || name.eq_ignore_ascii_case("border-left-width") {
      PropId::BorderLeft
    } else if name.eq_ignore_ascii_case("outline") || name.eq_ignore_ascii_case("outline-width") {
      PropId::Outline
    } else if name.eq_ignore_ascii_case("font-size") {
      PropId::FontSize
    } else if name.eq_ignore_ascii_case("font-weight") {
      PropId::FontWeight
    } else if name.eq_ignore_ascii_case("font-style") {
      PropId::FontStyle
    } else if name.eq_ignore_ascii_case("line-height") {
      PropId::LineHeight
    } else if name.eq_ignore_ascii_case("width") {
      PropId::Width
    } else if name.eq_ignore_ascii_case("height") {
      PropId::Height
    } else if name.eq_ignore_ascii_case("min-width") {
      PropId::MinWidth
    } else if name.eq_ignore_ascii_case("min-height") {
      PropId::MinHeight
    } else if name.eq_ignore_ascii_case("max-width") {
      PropId::MaxWidth
    } else if name.eq_ignore_ascii_case("max-height") {
      PropId::MaxHeight
    } else if name.eq_ignore_ascii_case("padding") {
      PropId::Padding
    } else if name.eq_ignore_ascii_case("padding-top") || name.eq_ignore_ascii_case("padding-block-start") {
      PropId::PaddingTop
    } else if name.eq_ignore_ascii_case("padding-bottom") || name.eq_ignore_ascii_case("padding-block-end") {
      PropId::PaddingBottom
    } else if name.eq_ignore_ascii_case("padding-left") || name.eq_ignore_ascii_case("padding-inline-start") {
      PropId::PaddingLeft
    } else if name.eq_ignore_ascii_case("padding-right") || name.eq_ignore_ascii_case("padding-inline-end") {
      PropId::PaddingRight
    } else if name.eq_ignore_ascii_case("padding-inline") {
      PropId::PaddingInline
    } else if name.eq_ignore_ascii_case("padding-block") {
      PropId::PaddingBlock
    } else if name.eq_ignore_ascii_case("margin") {
      PropId::Margin
    } else if name.eq_ignore_ascii_case("margin-top") || name.eq_ignore_ascii_case("margin-block-start") {
      PropId::MarginTop
    } else if name.eq_ignore_ascii_case("margin-bottom") || name.eq_ignore_ascii_case("margin-block-end") {
      PropId::MarginBottom
    } else if name.eq_ignore_ascii_case("margin-left") || name.eq_ignore_ascii_case("margin-inline-start") {
      PropId::MarginLeft
    } else if name.eq_ignore_ascii_case("margin-right") || name.eq_ignore_ascii_case("margin-inline-end") {
      PropId::MarginRight
    } else if name.eq_ignore_ascii_case("margin-inline") {
      PropId::MarginInline
    } else if name.eq_ignore_ascii_case("margin-block") {
      PropId::MarginBlock
    } else if name.eq_ignore_ascii_case("gap") {
      PropId::Gap
    } else if name.eq_ignore_ascii_case("row-gap") {
      PropId::RowGap
    } else if name.eq_ignore_ascii_case("column-gap") {
      PropId::ColumnGap
    } else if name.eq_ignore_ascii_case("flex") {
      PropId::Flex
    } else if name.eq_ignore_ascii_case("flex-direction") {
      PropId::FlexDirection
    } else if name.eq_ignore_ascii_case("flex-wrap") {
      PropId::FlexWrap
    } else if name.eq_ignore_ascii_case("flex-grow") {
      PropId::FlexGrow
    } else if name.eq_ignore_ascii_case("flex-shrink") {
      PropId::FlexShrink
    } else if name.eq_ignore_ascii_case("justify-content") {
      PropId::JustifyContent
    } else if name.eq_ignore_ascii_case("grid-template-columns") {
      PropId::GridTemplateColumns
    } else if name.eq_ignore_ascii_case("grid-auto-flow") {
      PropId::GridAutoFlow
    } else if name.eq_ignore_ascii_case("aspect-ratio") {
      PropId::AspectRatio
    } else if name.eq_ignore_ascii_case("object-fit") {
      PropId::ObjectFit
    } else if name.eq_ignore_ascii_case("overflow") {
      PropId::Overflow
    } else if name.eq_ignore_ascii_case("clip") {
      PropId::Clip
    } else if name.eq_ignore_ascii_case("clip-path") {
      PropId::ClipPath
    } else if name.eq_ignore_ascii_case("position") {
      PropId::Position
    } else if name.eq_ignore_ascii_case("inset") {
      PropId::Inset
    } else if name.eq_ignore_ascii_case("pointer-events") {
      PropId::PointerEvents
    } else if name.eq_ignore_ascii_case("image-rendering") {
      PropId::ImageRendering
    } else if name.eq_ignore_ascii_case("font") {
      PropId::Font
    } else if name.eq_ignore_ascii_case("font-family") {
      PropId::FontFamily
    } else if name.eq_ignore_ascii_case("font-display") {
      PropId::FontDisplay
    } else if name.eq_ignore_ascii_case("src") {
      PropId::Src
    } else if name.eq_ignore_ascii_case("unicode-range") {
      PropId::UnicodeRange
    } else {
      return None;
    };
    Some(PropKey::Std(std))
  }

  fn parse_declarations(input: &mut Parser<'_, '_>) -> Vec<Decl> {
    let mut out = Vec::new();
    let mut dp = DeclListParser;
    let parser = RuleBodyParser::new(input, &mut dp);
    for d in parser.flatten() {
      out.push(d);
    }
    out
  }

  fn parse_inline_style(raw: &str) -> Vec<Decl> {
    let mut pi = ParserInput::new(raw);
    let mut parser = Parser::new(&mut pi);
    parse_declarations(&mut parser)
  }

  fn collect_raw(input: &mut Parser<'_, '_>) -> String {
    let start = input.position();
    while input.next_including_whitespace_and_comments().is_ok() {}
    input.slice_from(start).to_string()
  }

  fn strip_important(s: &str) -> Option<&str> {
    let trimmed = s.trim_end();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 10 && bytes[bytes.len() - 10..].eq_ignore_ascii_case(b"!important") {
      return Some(trimmed[..bytes.len() - 10].trim_end());
    }
    if let Some(idx) = trimmed.rfind('!')
      && trimmed[idx + 1..].trim().eq_ignore_ascii_case("important") {
        return Some(trimmed[..idx].trim_end());
      }
    None
  }

  use super::eval_media_query;

  #[cfg(not(feature = "css-cache"))]
  fn flatten_rules(
    parsed: Vec<ParsedRule>,
    rules: &mut Vec<StyleRule>,
    simple_classes: &mut HashMap<String, Vec<SimpleClassRule>>,
    fonts: &mut Vec<FontFaceRule>,
  ) {
    for r in parsed {
      match r {
        ParsedRule::Style(sr) => rules.push(sr),
        ParsedRule::SimpleClass(sc) => {
          simple_classes
            .entry(sc.class_name.clone())
            .or_default()
            .push(sc);
        }
        ParsedRule::FontFace(ff) => fonts.push(ff),
        ParsedRule::Nested(v) => flatten_rules(v, rules, simple_classes, fonts),
        ParsedRule::Skipped => {}
      }
    }
  }

  #[cfg(feature = "css-cache")]
  struct MediaCond {
    parent: Option<u32>,
    query: String,
  }

  #[cfg(feature = "css-cache")]
  struct CachedSimpleClassRule {
    decls: Vec<Decl>,
    local_order: usize,
    local_layer: u16,
    media_id: Option<u32>,
    layer_block_id: Option<u32>,
    rule_bytes: u32,
  }

  #[cfg(feature = "css-cache")]
  struct CachedStyleRule {
    selectors: SelectorList<DomSelectorImpl>,
    decls: Vec<Decl>,
    local_order: usize,
    local_layer: u16,
    media_id: Option<u32>,
    rule_bytes: u32,
  }

  #[cfg(feature = "css-cache")]
  struct CachedEmptyComplexRule {
    selectors: SelectorList<DomSelectorImpl>,
    media_id: Option<u32>,
    layer_block_id: Option<u32>,
    rule_bytes: u32,
  }

  #[cfg(feature = "css-cache")]
  enum PseudoTarget {
    Class(String),
    Tag(String),
  }

  #[cfg(feature = "css-cache")]
  struct CachedPseudoRule {
    target: PseudoTarget,
    has_content: bool,
    media_id: Option<u32>,
    layer_block_id: Option<u32>,
    rule_bytes: u32,
  }

  #[cfg(feature = "css-cache")]
  struct CachedFontFace {
    rule: FontFaceRule,
    media_id: Option<u32>,
  }

  #[cfg(feature = "css-cache")]
  struct CachedLayerBlock {
    parent_block_id: Option<u32>,
    media_id: Option<u32>,
    block_bytes: usize,
    local_order_start: usize,
    local_order_end: usize,
    has_complex_rules: bool,
  }

  #[cfg(feature = "css-cache")]
  pub(crate) struct ParsedSheet {
    pub(crate) raw_bytes: usize,
    parsed_bytes: usize,
    token_length: usize,
    media_queries: Vec<MediaCond>,
    layer_names: Vec<String>,
    imports: Vec<String>,
    simple_classes: HashMap<String, Vec<CachedSimpleClassRule>>,
    complex_rules: Vec<CachedStyleRule>,
    empty_complex_rules: Vec<CachedEmptyComplexRule>,
    pseudo_rules: Vec<CachedPseudoRule>,
    font_faces: Vec<CachedFontFace>,
    layer_blocks: Vec<CachedLayerBlock>,
    order_count: usize,
    pub(crate) approx_heap_bytes: usize,
  }

  #[cfg(feature = "css-cache")]
  #[derive(Clone, Copy)]
  struct DomFilter<'a> {
    viewport_width_px: f64,
    dark_mode: bool,
    classes: &'a HashSet<&'a str>,
    tags: &'a HashSet<&'a str>,
    ids: &'a HashSet<&'a str>,
    attrs: &'a HashSet<&'a str>,
  }

  #[cfg(feature = "css-cache")]
  enum SheetSelPrelude {
    SimpleClass(String, usize),
    Full(SelectorList<DomSelectorImpl>, usize),
    Pseudo(PseudoTarget, usize),
    Skip,
  }

  #[cfg(feature = "css-cache")]
  enum SheetAtPrelude {
    Media(String),
    Layer(u16, usize),
    Supports,
    FontFace,
    Ignore,
  }

  #[cfg(feature = "css-cache")]
  struct SheetParser<'a> {
    local_order: &'a mut usize,
    layers: &'a mut LayerTracker,
    current_layer_rank: u16,
    current_layer_block_id: Option<u32>,
    current_media_id: Option<u32>,
    in_inactive_media: bool,
    dom_filter: Option<DomFilter<'a>>,
    media_queries: &'a mut Vec<MediaCond>,
    imports: &'a mut Vec<String>,
    simple_classes: &'a mut HashMap<String, Vec<CachedSimpleClassRule>>,
    complex_rules: &'a mut Vec<CachedStyleRule>,
    empty_complex_rules: &'a mut Vec<CachedEmptyComplexRule>,
    pseudo_rules: &'a mut Vec<CachedPseudoRule>,
    font_faces: &'a mut Vec<CachedFontFace>,
    layer_blocks: &'a mut Vec<CachedLayerBlock>,
  }

  #[cfg(feature = "css-cache")]
  fn raw_block_has_pseudo_content(raw_block: &str) -> bool {
    if let Some(ci) = raw_block.to_ascii_lowercase().find("content:") {
      let val = raw_block[ci + 8..].split(';').next().unwrap_or("").trim();
      !val.is_empty() && !matches!(val, "none" | "normal" | "\"\"" | "''" | "\" \"" | "' '")
    } else {
      false
    }
  }

  #[cfg(feature = "css-cache")]
  impl<'i, 'a> QualifiedRuleParser<'i> for SheetParser<'a> {
    type Prelude = SheetSelPrelude;
    type QualifiedRule = ();
    type Error = ();

    fn parse_prelude<'t>(
      &mut self,
      input: &mut Parser<'i, 't>,
    ) -> Result<Self::Prelude, ParseError<'i, Self::Error>> {
      let start_byte = input.position().byte_index();
      if self.in_inactive_media {
        let _ = collect_raw(input);
        return Ok(SheetSelPrelude::Skip);
      }
      let state = input.state();
      if let Some(cls) = try_parse_single_class_selector(input) {
        if let Some(df) = self.dom_filter
          && !df.classes.contains(cls.as_str())
        {
          return Ok(SheetSelPrelude::Skip);
        }
        return Ok(SheetSelPrelude::SimpleClass(cls, start_byte));
      }
      input.reset(&state);
      let raw_sel = collect_raw(input);
      let trimmed = raw_sel.trim();
      if !trimmed.contains(',') && !trimmed.contains(":not(") {
        if trimmed.contains(":hover")
          || trimmed.contains(":focus")
          || trimmed.contains(":active")
          || trimmed.contains("::placeholder")
          || trimmed.contains("::selection")
        {
          return Ok(SheetSelPrelude::Skip);
        }
        if trimmed.contains("::before") || trimmed.contains("::after") || trimmed.contains("::marker") {
          let base = trimmed.split("::").next().unwrap_or("").trim();
          if let Some(dot) = base.rfind('.') {
            let cls_tok = base[dot + 1..]
              .split(|c: char| c.is_ascii_whitespace() || matches!(c, ':' | '[' | '>' | '+' | '~'))
              .next()
              .unwrap_or("")
              .replace('\\', "");
            if cls_tok.is_empty() {
              return Ok(SheetSelPrelude::Skip);
            }
            if let Some(df) = self.dom_filter
              && !df.classes.contains(cls_tok.as_str())
            {
              return Ok(SheetSelPrelude::Skip);
            }
            return Ok(SheetSelPrelude::Pseudo(PseudoTarget::Class(cls_tok), start_byte));
          }
          let tag_tok = base
            .split(|c: char| c.is_ascii_whitespace() || matches!(c, '>' | '+' | '~'))
            .next_back()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
          if let Some(df) = self.dom_filter
            && !(tag_tok.is_empty() || tag_tok == "*" || df.tags.contains(tag_tok.as_str()))
          {
            return Ok(SheetSelPrelude::Skip);
          }
          return Ok(SheetSelPrelude::Pseudo(PseudoTarget::Tag(tag_tok), start_byte));
        }
      }

      let mut pi = ParserInput::new(trimmed);
      let mut sp = Parser::new(&mut pi);
      SelectorList::parse(&DomSelParser, &mut sp, ParseRelative::No)
        .map(|list| SheetSelPrelude::Full(list, start_byte))
        .map_err(|_| state.source_location().new_custom_error(()))
    }

    fn parse_block<'t>(
      &mut self,
      prelude: Self::Prelude,
      _start: &cssparser::ParserState,
      input: &mut Parser<'i, 't>,
    ) -> Result<Self::QualifiedRule, ParseError<'i, Self::Error>> {
      match prelude {
        SheetSelPrelude::Skip => {
          while input.next_including_whitespace_and_comments().is_ok() {}
          Ok(())
        }
        SheetSelPrelude::Pseudo(target, start_byte) => {
          let raw_block = collect_raw(input);
          let len = input.position().byte_index().saturating_sub(start_byte) + 1;
          let has_content =
            matches!(&target, PseudoTarget::Class(_)) && raw_block_has_pseudo_content(&raw_block);
          self.pseudo_rules.push(CachedPseudoRule {
            target,
            has_content,
            media_id: self.current_media_id,
            layer_block_id: self.current_layer_block_id,
            rule_bytes: len.min(u32::MAX as usize) as u32,
          });
          Ok(())
        }
        SheetSelPrelude::SimpleClass(cls, start_byte) => {
          let decls = parse_declarations(input);
          let len = input.position().byte_index().saturating_sub(start_byte) + 1;
          let local_order = if decls.is_empty() {
            0
          } else {
            let ord = *self.local_order;
            *self.local_order += 1;
            ord
          };
          self
            .simple_classes
            .entry(cls)
            .or_default()
            .push(CachedSimpleClassRule {
              decls,
              local_order,
              local_layer: self.current_layer_rank,
              media_id: self.current_media_id,
              layer_block_id: self.current_layer_block_id,
              rule_bytes: len.min(u32::MAX as usize) as u32,
            });
          Ok(())
        }
        SheetSelPrelude::Full(list, start_byte) => {
          let decls = parse_declarations(input);
          let len = input.position().byte_index().saturating_sub(start_byte) + 1;
          let rule_bytes = len.min(u32::MAX as usize) as u32;
          if decls.is_empty() {
            if self.dom_filter.is_none_or(|df| {
              selector_list_possibly_matches(&list, df.classes, df.tags, df.ids, df.attrs)
            }) {
              self.empty_complex_rules.push(CachedEmptyComplexRule {
                selectors: list,
                media_id: self.current_media_id,
                layer_block_id: self.current_layer_block_id,
                rule_bytes,
              });
            }
            return Ok(());
          }
          let ord = *self.local_order;
          *self.local_order += 1;
          self.complex_rules.push(CachedStyleRule {
            selectors: list,
            decls,
            local_order: ord,
            local_layer: self.current_layer_rank,
            media_id: self.current_media_id,
            rule_bytes,
          });
          Ok(())
        }
      }
    }
  }

  #[cfg(feature = "css-cache")]
  impl<'i, 'a> AtRuleParser<'i> for SheetParser<'a> {
    type Prelude = SheetAtPrelude;
    type AtRule = ();
    type Error = ();

    fn parse_prelude<'t>(
      &mut self,
      name: CowRcStr<'i>,
      input: &mut Parser<'i, 't>,
    ) -> Result<Self::Prelude, ParseError<'i, Self::Error>> {
      let start_byte = input.position().byte_index();
      let lower = name.to_ascii_lowercase();
      let prelude_text = collect_raw(input);
      match lower.as_str() {
        "media" => Ok(SheetAtPrelude::Media(prelude_text)),
        "layer" => {
          let trimmed = prelude_text.trim();
          if trimmed.contains(',') {
            for part in trimmed.split(',') {
              let _ = self.layers.rank(part);
            }
            Ok(SheetAtPrelude::Ignore)
          } else {
            let rank = self.layers.rank(trimmed);
            Ok(SheetAtPrelude::Layer(rank, start_byte))
          }
        }
        "supports" | "container" => Ok(SheetAtPrelude::Supports),
        "font-face" => Ok(SheetAtPrelude::FontFace),
        "import" => {
          let trimmed = prelude_text.trim();
          let raw_url = if let Some(rest) = trimmed.strip_prefix("url(") {
            rest.split(')').next().unwrap_or("").trim().trim_matches(|c| c == '"' || c == '\'')
          } else {
            trimmed
              .split_ascii_whitespace()
              .next()
              .unwrap_or("")
              .trim_matches(|c| c == '"' || c == '\'')
          };
          if !raw_url.is_empty() && !raw_url.starts_with("data:") {
            self.imports.push(raw_url.to_string());
          }
          Ok(SheetAtPrelude::Ignore)
        }
        _ => Ok(SheetAtPrelude::Ignore),
      }
    }

    fn rule_without_block(
      &mut self,
      _prelude: Self::Prelude,
      _start: &cssparser::ParserState,
    ) -> Result<Self::AtRule, ()> {
      Ok(())
    }

    fn parse_block<'t>(
      &mut self,
      prelude: Self::Prelude,
      _start: &cssparser::ParserState,
      input: &mut Parser<'i, 't>,
    ) -> Result<Self::AtRule, ParseError<'i, Self::Error>> {
      match prelude {
        SheetAtPrelude::Media(query) => {
          let (next_media_id, next_inactive) = if let Some(df) = self.dom_filter {
            let active = eval_media_query(&query, df.viewport_width_px, df.dark_mode);
            (self.current_media_id, self.in_inactive_media || !active)
          } else {
            let id = self.media_queries.len() as u32;
            self.media_queries.push(MediaCond {
              parent: self.current_media_id,
              query,
            });
            (Some(id), false)
          };
          let mut inner = SheetParser {
            local_order: self.local_order,
            layers: self.layers,
            current_layer_rank: self.current_layer_rank,
            current_layer_block_id: self.current_layer_block_id,
            current_media_id: next_media_id,
            in_inactive_media: next_inactive,
            dom_filter: self.dom_filter,
            media_queries: self.media_queries,
            imports: self.imports,
            simple_classes: self.simple_classes,
            complex_rules: self.complex_rules,
            empty_complex_rules: self.empty_complex_rules,
            pseudo_rules: self.pseudo_rules,
            font_faces: self.font_faces,
            layer_blocks: self.layer_blocks,
          };
          let iter = StyleSheetParser::new(input, &mut inner);
          for _ in iter {}
          Ok(())
        }
        SheetAtPrelude::Supports => {
          let mut inner = SheetParser {
            local_order: self.local_order,
            layers: self.layers,
            current_layer_rank: self.current_layer_rank,
            current_layer_block_id: self.current_layer_block_id,
            current_media_id: self.current_media_id,
            in_inactive_media: self.in_inactive_media,
            dom_filter: self.dom_filter,
            media_queries: self.media_queries,
            imports: self.imports,
            simple_classes: self.simple_classes,
            complex_rules: self.complex_rules,
            empty_complex_rules: self.empty_complex_rules,
            pseudo_rules: self.pseudo_rules,
            font_faces: self.font_faces,
            layer_blocks: self.layer_blocks,
          };
          let iter = StyleSheetParser::new(input, &mut inner);
          for _ in iter {}
          Ok(())
        }
        SheetAtPrelude::Layer(rank, start_byte) => {
          let block_id = if !self.in_inactive_media {
            let id = self.layer_blocks.len() as u32;
            self.layer_blocks.push(CachedLayerBlock {
              parent_block_id: self.current_layer_block_id,
              media_id: self.current_media_id,
              block_bytes: 0,
              local_order_start: *self.local_order,
              local_order_end: *self.local_order,
              has_complex_rules: false,
            });
            Some(id)
          } else {
            None
          };
          let complex_before = self.complex_rules.len();
          let mut inner = SheetParser {
            local_order: self.local_order,
            layers: self.layers,
            current_layer_rank: rank,
            current_layer_block_id: block_id.or(self.current_layer_block_id),
            current_media_id: self.current_media_id,
            in_inactive_media: self.in_inactive_media,
            dom_filter: self.dom_filter,
            media_queries: self.media_queries,
            imports: self.imports,
            simple_classes: self.simple_classes,
            complex_rules: self.complex_rules,
            empty_complex_rules: self.empty_complex_rules,
            pseudo_rules: self.pseudo_rules,
            font_faces: self.font_faces,
            layer_blocks: self.layer_blocks,
          };
          let iter = StyleSheetParser::new(input, &mut inner);
          for _ in iter {}
          if let Some(id) = block_id {
            let block_bytes = input.position().byte_index().saturating_sub(start_byte) + 1;
            let lb = &mut self.layer_blocks[id as usize];
            lb.block_bytes = block_bytes;
            lb.local_order_end = *self.local_order;
            lb.has_complex_rules = self.complex_rules.len() > complex_before;
          }
          Ok(())
        }
        SheetAtPrelude::FontFace => {
          if self.in_inactive_media {
            while input.next_including_whitespace_and_comments().is_ok() {}
            return Ok(());
          }
          let decls = parse_declarations(input);
          let mut family = String::new();
          let mut display = None;
          let mut src = None;
          let mut unicode_range = None;
          for d in decls {
            match d.prop {
              PropKey::Std(PropId::FontFamily) => {
                family = d.val.trim_matches(|c| c == '"' || c == '\'').to_string()
              }
              PropKey::Std(PropId::FontDisplay) => display = Some(d.val.trim().to_ascii_lowercase()),
              PropKey::Std(PropId::Src) => src = Some(d.val),
              PropKey::Std(PropId::UnicodeRange) => unicode_range = Some(d.val),
              _ => {}
            }
          }
          self.font_faces.push(CachedFontFace {
            rule: FontFaceRule {
              font_family: family,
              font_display: display,
              src,
              unicode_range,
            },
            media_id: self.current_media_id,
          });
          Ok(())
        }
        SheetAtPrelude::Ignore => {
          while input.next_including_whitespace_and_comments().is_ok() {}
          Ok(())
        }
      }
    }
  }

  #[cfg(feature = "css-cache")]
  fn estimate_decls_heap(decls: &[Decl]) -> usize {
    std::mem::size_of_val(decls)
      + decls
        .iter()
        .map(|d| {
          d.val.capacity()
            + match &d.prop {
              PropKey::Custom(s) => s.capacity(),
              PropKey::Std(_) => 0,
            }
        })
        .sum::<usize>()
  }

  #[cfg(feature = "css-cache")]
  fn estimate_parsed_sheet_heap(sheet: &ParsedSheet) -> usize {
    let mut bytes = std::mem::size_of::<ParsedSheet>();
    bytes += sheet.media_queries.capacity() * std::mem::size_of::<MediaCond>();
    for mq in &sheet.media_queries {
      bytes += mq.query.capacity();
    }
    bytes += sheet.layer_names.capacity() * std::mem::size_of::<String>();
    for name in &sheet.layer_names {
      bytes += name.capacity();
    }
    bytes += sheet.imports.capacity() * std::mem::size_of::<String>();
    for imp in &sheet.imports {
      bytes += imp.capacity();
    }
    bytes += sheet.simple_classes.capacity()
      * (std::mem::size_of::<String>() + std::mem::size_of::<Vec<CachedSimpleClassRule>>() + 8);
    for (k, list) in &sheet.simple_classes {
      bytes += k.capacity() + list.capacity() * std::mem::size_of::<CachedSimpleClassRule>();
      for r in list {
        bytes += estimate_decls_heap(&r.decls);
      }
    }
    bytes += sheet.complex_rules.capacity() * std::mem::size_of::<CachedStyleRule>();
    for r in &sheet.complex_rules {
      bytes += 128 + estimate_decls_heap(&r.decls);
    }
    bytes += sheet.empty_complex_rules.capacity() * (std::mem::size_of::<CachedEmptyComplexRule>() + 128);
    bytes += sheet.pseudo_rules.capacity() * std::mem::size_of::<CachedPseudoRule>();
    for pr in &sheet.pseudo_rules {
      bytes += match &pr.target {
        PseudoTarget::Class(s) | PseudoTarget::Tag(s) => s.capacity(),
      };
    }
    bytes += sheet.font_faces.capacity() * std::mem::size_of::<CachedFontFace>();
    for ff in &sheet.font_faces {
      bytes += ff.rule.font_family.capacity()
        + ff.rule.font_display.as_ref().map_or(0, String::capacity)
        + ff.rule.src.as_ref().map_or(0, String::capacity)
        + ff.rule.unicode_range.as_ref().map_or(0, String::capacity);
    }
    bytes += sheet.layer_blocks.capacity() * std::mem::size_of::<CachedLayerBlock>();
    bytes
  }

  fn slice_utf8_cap(css: &str, cap: usize) -> &str {
    if css.len() > cap {
      let mut end = cap;
      while end > 0 && !css.is_char_boundary(end) {
        end -= 1;
      }
      &css[..end]
    } else {
      css
    }
  }

  #[cfg(feature = "css-cache")]
  fn parse_sheet_impl(slice: &str, raw_bytes: usize, dom_filter: Option<DomFilter<'_>>) -> ParsedSheet {
    let token_length = if slice.len() >= 2048 {
      compute_css_token_length(slice)
    } else {
      slice.len()
    };
    let mut local_order = 0usize;
    let mut layers = LayerTracker::new();
    let mut media_queries = Vec::new();
    let mut imports = Vec::new();
    let mut simple_classes = HashMap::new();
    let mut complex_rules = Vec::new();
    let mut empty_complex_rules = Vec::new();
    let mut pseudo_rules = Vec::new();
    let mut font_faces = Vec::new();
    let mut layer_blocks = Vec::new();

    let mut pi = ParserInput::new(slice);
    let mut parser = Parser::new(&mut pi);
    let mut sp = SheetParser {
      local_order: &mut local_order,
      layers: &mut layers,
      current_layer_rank: u16::MAX,
      current_layer_block_id: None,
      current_media_id: None,
      in_inactive_media: false,
      dom_filter,
      media_queries: &mut media_queries,
      imports: &mut imports,
      simple_classes: &mut simple_classes,
      complex_rules: &mut complex_rules,
      empty_complex_rules: &mut empty_complex_rules,
      pseudo_rules: &mut pseudo_rules,
      font_faces: &mut font_faces,
      layer_blocks: &mut layer_blocks,
    };
    let iter = StyleSheetParser::new(&mut parser, &mut sp);
    for _ in iter {}

    let mut sheet = ParsedSheet {
      raw_bytes,
      parsed_bytes: slice.len(),
      token_length,
      media_queries,
      layer_names: layers.order,
      imports,
      simple_classes,
      complex_rules,
      empty_complex_rules,
      pseudo_rules,
      font_faces,
      layer_blocks,
      order_count: local_order,
      approx_heap_bytes: 0,
    };
    if dom_filter.is_none() {
      sheet.approx_heap_bytes = estimate_parsed_sheet_heap(&sheet);
    }
    sheet
  }

  #[cfg(feature = "css-cache")]
  pub(crate) fn parse_sheet_for_cache(css: &str) -> ParsedSheet {
    let slice = slice_utf8_cap(css, MAX_CSS_BYTES_PER_SHEET);
    parse_sheet_impl(slice, css.len(), None)
  }

  #[cfg(feature = "css-cache")]
  struct ActiveComplexRule<'a> {
    selectors: &'a SelectorList<DomSelectorImpl>,
    decls: &'a [Decl],
    order: usize,
    layer_rank: u16,
    sheet_idx: u16,
    rule_bytes: u32,
  }

  #[cfg(feature = "css-cache")]
  struct ActiveSimpleClassRule<'a> {
    decls: &'a [Decl],
    order: usize,
    layer_rank: u16,
  }

  #[cfg(feature = "css-cache")]
  enum HeldSheet {
    Owned(Box<ParsedSheet>),
    Shared(std::sync::Arc<ParsedSheet>),
    Inactive { parsed_bytes: usize, token_length: usize },
  }

  #[cfg(feature = "css-cache")]
  struct HeldEntry<'a> {
    label: Cow<'a, str>,
    transfer_bytes: usize,
    active: bool,
    sheet: HeldSheet,
  }

  #[cfg(feature = "css-cache")]
  #[inline]
  fn remap_layer(local_layer: u16, layer_remap: &[u16]) -> u16 {
    if local_layer >= u16::MAX - 1 {
      local_layer
    } else {
      layer_remap.get(local_layer as usize).copied().unwrap_or(u16::MAX - 2)
    }
  }

  struct StylesheetSource<'a> {
    label: Cow<'a, str>,
    css: &'a str,
    #[cfg(feature = "css-cache")]
    content_hash: Option<&'a str>,
    #[cfg(feature = "css-cache")]
    cacheable: bool,
    transfer_bytes: usize,
    active: bool,
  }

  fn inline_stylesheet<'a>(index: usize, css: &'a str, opts: &CssOptions<'_>) -> StylesheetSource<'a> {
    let ratio = if opts.html_compression_ratio > 0.0 { opts.html_compression_ratio } else { 1.0 };
    StylesheetSource {
      label: Cow::Owned(format!("inline-style#{index}")),
      css,
      #[cfg(feature = "css-cache")]
      content_hash: None,
      #[cfg(feature = "css-cache")]
      cacheable: false,
      transfer_bytes: (css.len() as f64 * ratio).round() as usize,
      active: true,
    }
  }

  pub fn compute_styles_from_inputs(
    doc: &Document,
    external_css: &[(&str, &str, usize)],
    opts: &CssOptions<'_>,
  ) -> StyleEngine {
    let inline = doc.inline_styles.iter().enumerate()
      .map(|(index, css)| inline_stylesheet(index, css, opts));
    let external = external_css.iter().map(|&(label, css, transfer_bytes)| StylesheetSource {
      label: Cow::Borrowed(label),
      css,
      #[cfg(feature = "css-cache")]
      content_hash: None,
      #[cfg(feature = "css-cache")]
      cacheable: false,
      transfer_bytes,
      active: true,
    });
    compute_styles_impl(doc, &mut inline.chain(external), opts)
  }

  pub fn compute_page_styles_impl(
    doc: &Document,
    external_css: &[StylesheetInput],
    page_url: &str,
    opts: &CssOptions<'_>,
  ) -> StyleEngine {
    let matches_media = |media: Option<&str>| {
      media.is_none_or(|query| eval_media_query(query, opts.viewport_width_px, opts.dark_mode_emulated))
    };
    let active_element = |id: NodeId, el: &crate::html::ElementData| {
      !el.in_template && !doc.has_ancestor_tag(id, "noscript") && !el.has_attr("disabled")
        && !el.has_link_rel("alternate") && matches_media(el.attr("media"))
    };
    let mut inline = doc.inline_styles.iter().enumerate().map(|(index, css)| {
      let node = doc.inline_style_nodes.get(index).copied().flatten();
      let mut source = inline_stylesheet(index, css, opts);
      if let Some(id) = node
        && let Some(el) = doc.element(id) {
        source.active = active_element(id, el);
      }
      (node, source)
    }).peekable();
    if external_css.is_empty() {
      return compute_styles_impl(doc, &mut inline.map(|(_, sheet)| sheet), opts);
    }

    let external = |sheet: &StylesheetInput| matches_media(sheet.media.as_deref());
    let base = doc.stylesheet_base_url(page_url);
    let mut by_url = HashMap::<String, VecDeque<usize>>::new();
    for (index, sheet) in external_css.iter().enumerate() {
      if let Some(href) = sheet.href.as_deref().and_then(|href| resolve_stylesheet_url(base.as_ref(), href)) {
        by_url.entry(href).or_default().push_back(index);
      }
    }

    let mut sources: Vec<StylesheetSource<'_>> = Vec::with_capacity(doc.inline_styles.len() + external_css.len());
    let mut reported = vec![None::<usize>; external_css.len()];
    for (id, el, raw_href) in doc.stylesheet_links() {
      let Some(href) = resolve_stylesheet_url(base.as_ref(), raw_href) else { continue };
      let Some(indices) = by_url.get_mut(&href) else { continue };
      let Some(&index) = indices.front() else { continue };
      // One fetched body can supply every occurrence of a linked URL.
      if indices.len() > 1 {
        indices.pop_front();
      }
      while inline.peek().is_some_and(|(node, _)| node.is_some_and(|node| node < id)) {
        sources.extend(inline.next().map(|(_, sheet)| sheet));
      }
      let sheet = &external_css[index];
      let active = active_element(id, el) && external(sheet);
      let mut transfer_bytes = sheet.transfer_bytes.unwrap_or_else(|| stylesheet_raw_len(sheet));
      if let Some(previous) = reported[index] {
        // Count transferred bytes once, attributing them to an active occurrence when possible.
        if !active {
          continue;
        }
        if sources[previous].active {
          transfer_bytes = 0;
        } else {
          sources[previous].transfer_bytes = 0;
          reported[index] = Some(sources.len());
        }
      } else {
        reported[index] = Some(sources.len());
      }
      sources.push(StylesheetSource {
        label: Cow::Owned(href),
        css: &sheet.content,
        #[cfg(feature = "css-cache")]
        content_hash: sheet.content_hash.as_deref(),
        #[cfg(feature = "css-cache")]
        cacheable: true,
        transfer_bytes,
        active,
      });
    }
    sources.extend(inline.map(|(_, sheet)| sheet));
    for (sheet, occurrence) in external_css.iter().zip(reported) {
      if occurrence.is_none() {
        sources.push(StylesheetSource {
          label: Cow::Borrowed(sheet.href.as_deref().unwrap_or("external-stylesheet")),
          css: &sheet.content,
          #[cfg(feature = "css-cache")]
          content_hash: sheet.content_hash.as_deref(),
          #[cfg(feature = "css-cache")]
          cacheable: true,
          transfer_bytes: sheet.transfer_bytes.unwrap_or_else(|| stylesheet_raw_len(sheet)),
          active: external(sheet),
        });
      }
    }
    compute_styles_impl(doc, &mut sources.into_iter(), opts)
  }

  fn compute_styles_impl<'a>(
    doc: &Document,
    // Keep one copy of the cascade engine in WASM for both inline and linked sheets.
    stylesheets: &mut dyn Iterator<Item = StylesheetSource<'a>>,
    opts: &CssOptions<'_>,
  ) -> StyleEngine {
    // 1) Collect DOM classes, tags, ids, attrs (~0.1ms) to skip 81-85% of unused Tailwind rules & score unused CSS accurately!
    let mut dom_classes: HashSet<&str> = HashSet::with_capacity(256);
    let mut dom_tags: HashSet<&str> = HashSet::with_capacity(64);
    let mut dom_ids: HashSet<&str> = HashSet::with_capacity(64);
    let mut dom_attrs: HashSet<&str> = HashSet::with_capacity(64);
    if let Some(synth) = opts.synthetic_root_class {
      dom_classes.insert(synth);
    }
    // Inline style attributes still cascade when there are no sheets to index.
    if stylesheets.size_hint().1 != Some(0) {
      for id in doc.element_ids() {
        if let Some(el) = doc.element(id) {
          dom_tags.insert(el.tag.as_str());
          if let Some(eid) = el.id() {
            dom_ids.insert(eid);
          }
          for (k, _) in &el.attrs {
            dom_attrs.insert(k.as_str());
          }
          dom_classes.extend(el.classes());
        }
      }
    }

    #[cfg(not(feature = "css-cache"))]
    let mut rules: Vec<StyleRule> = Vec::new();
    #[cfg(not(feature = "css-cache"))]
    let mut simple_classes: HashMap<String, Vec<SimpleClassRule>> = HashMap::new();
    #[cfg(feature = "css-cache")]
    let mut rules: Vec<ActiveComplexRule<'_>> = Vec::new();
    #[cfg(feature = "css-cache")]
    let mut simple_classes: HashMap<&str, Vec<ActiveSimpleClassRule<'_>>> = HashMap::new();
    let mut font_faces: Vec<FontFaceRule> = Vec::new();
    let mut unminified_css: Vec<(String, usize, usize, f64)> = Vec::new();
    let mut css_imports: Vec<(String, String)> = Vec::new();
    let mut pending_layer_blocks: Vec<(u16, usize, usize, usize)> = Vec::new();
    let mut pseudo_content_classes: HashSet<String> = HashSet::new();
    #[cfg(feature = "css-cache")]
    let mut cache_warnings: Vec<String> = Vec::new();
    // Per-sheet usage stats: (label, transfer_bytes, content_len, used_rule_bytes)
    let mut sheet_stats: Vec<(String, usize, usize, usize)> = Vec::new();
    let mut order = 0usize;
    let mut layers = LayerTracker::new();

    // Parse inline <style> + external stylesheets under bounded per-sheet and total budgets.
    let mut budget = MAX_TOTAL_CSS_BYTES;

    #[cfg(not(feature = "css-cache"))]
    for StylesheetSource { label, css, transfer_bytes, active } in stylesheets {
      if budget == 0 {
        continue;
      }
      let sheet_cap = budget.min(MAX_CSS_BYTES_PER_SHEET);
      let slice = slice_utf8_cap(css, sheet_cap);
      budget = budget.saturating_sub(slice.len());

      // Unminified CSS check (exact Lighthouse `computeCSSTokenLength`: >=5% and >=2048B)
      if slice.len() >= 2048 {
        let tok_len = compute_css_token_length(slice);
        if slice.len() > tok_len {
          let ratio = (slice.len() - tok_len) as f64 / slice.len() as f64;
          let wasted = (transfer_bytes as f64 * ratio).round() as usize;
          if ratio >= 0.05 && wasted >= 2048 {
            unminified_css.push((label.to_string(), transfer_bytes, wasted, ratio * 100.0));
          }
        }
      }

      if !active {
        sheet_stats.push((label.into_owned(), transfer_bytes, slice.len(), 0));
        continue;
      }

      let sheet_idx = sheet_stats.len().min(u16::MAX as usize) as u16;
      let mut sheet_total_bytes = 0usize;
      let mut sheet_used_bytes = 0usize;

      let mut pi = ParserInput::new(slice);
      let mut parser = Parser::new(&mut pi);
      let mut tp = TopParser {
        order: &mut order,
        layers: &mut layers,
        current_layer_rank: u16::MAX,
        viewport_width_px: opts.viewport_width_px,
        dark_mode: opts.dark_mode_emulated,
        dom_classes: &dom_classes,
        dom_tags: &dom_tags,
        dom_ids: &dom_ids,
        dom_attrs: &dom_attrs,
        sheet_idx,
        sheet_label: &label,
        sheet_total_bytes: &mut sheet_total_bytes,
        sheet_used_bytes: &mut sheet_used_bytes,
        css_imports: &mut css_imports,
        pending_layer_blocks: &mut pending_layer_blocks,
        pseudo_content_classes: &mut pseudo_content_classes,
        in_inactive_media: false,
      };
      let mut parsed = Vec::new();
      let sheet = StyleSheetParser::new(&mut parser, &mut tp);
      for r in sheet.flatten() {
        parsed.push(r);
      }
      flatten_rules(parsed, &mut rules, &mut simple_classes, &mut font_faces);
      // Exact LH `unused-css.js` denominator: full `slice.len()` (includes @keyframes, comments, etc.)
      sheet_stats.push((label.into_owned(), transfer_bytes, slice.len(), sheet_used_bytes));
    }

    #[cfg(feature = "css-cache")]
    let held_entries: Vec<HeldEntry<'a>> = {
      let dom_filter = DomFilter {
        viewport_width_px: opts.viewport_width_px,
        dark_mode: opts.dark_mode_emulated,
        classes: &dom_classes,
        tags: &dom_tags,
        ids: &dom_ids,
        attrs: &dom_attrs,
      };
      let mut entries: Vec<HeldEntry<'a>> = Vec::new();
      for StylesheetSource {
        label,
        css,
        content_hash,
        cacheable,
        transfer_bytes,
        active,
      } in stylesheets
      {
        if budget == 0 {
          continue;
        }
        let sheet_cap = budget.min(MAX_CSS_BYTES_PER_SHEET);
        let non_empty_hash = content_hash.filter(|h| !h.is_empty());

        if cacheable && css.is_empty()
          && let Some(hash) = non_empty_hash
        {
          if let Some(arc) = super::cache::get_parsed(hash) {
            budget = budget.saturating_sub(arc.parsed_bytes);
            entries.push(HeldEntry {
              label,
              transfer_bytes,
              active,
              sheet: HeldSheet::Shared(arc),
            });
          } else {
            cache_warnings.push(format!(
              "Stylesheet cache miss for '{label}' (contentHash '{hash}'): stylesheet was evicted or never registered."
            ));
          }
          continue;
        }

        let budget_truncated = css.len() > sheet_cap && sheet_cap < MAX_CSS_BYTES_PER_SHEET;
        if cacheable && !budget_truncated {
          if !active {
            if let Some(hash) = non_empty_hash
              && let Some(arc) = super::cache::get_parsed(hash)
            {
              budget = budget.saturating_sub(arc.parsed_bytes);
              entries.push(HeldEntry {
                label,
                transfer_bytes,
                active: false,
                sheet: HeldSheet::Shared(arc),
              });
              continue;
            }
            let slice = slice_utf8_cap(css, sheet_cap);
            budget = budget.saturating_sub(slice.len());
            let token_length = if slice.len() >= 2048 {
              compute_css_token_length(slice)
            } else {
              slice.len()
            };
            entries.push(HeldEntry {
              label,
              transfer_bytes,
              active: false,
              sheet: HeldSheet::Inactive {
                parsed_bytes: slice.len(),
                token_length,
              },
            });
            continue;
          }
          let arc = super::cache::get_or_parse(non_empty_hash, css);
          budget = budget.saturating_sub(arc.parsed_bytes);
          entries.push(HeldEntry {
            label,
            transfer_bytes,
            active: true,
            sheet: HeldSheet::Shared(arc),
          });
          continue;
        }

        // Inline <style> or budget-truncated sheet: DOM-filtered fast path (never cached).
        let slice = slice_utf8_cap(css, sheet_cap);
        budget = budget.saturating_sub(slice.len());
        if !active {
          let token_length = if slice.len() >= 2048 {
            compute_css_token_length(slice)
          } else {
            slice.len()
          };
          entries.push(HeldEntry {
            label,
            transfer_bytes,
            active: false,
            sheet: HeldSheet::Inactive {
              parsed_bytes: slice.len(),
              token_length,
            },
          });
          continue;
        }
        let parsed = parse_sheet_impl(slice, css.len(), Some(dom_filter));
        entries.push(HeldEntry {
          label,
          transfer_bytes,
          active: true,
          sheet: HeldSheet::Owned(Box::new(parsed)),
        });
      }
      entries
    };

    #[cfg(feature = "css-cache")]
    for entry in &held_entries {
      let (parsed_bytes, token_length) = match &entry.sheet {
        HeldSheet::Owned(s) => (s.parsed_bytes, s.token_length),
        HeldSheet::Shared(s) => (s.parsed_bytes, s.token_length),
        HeldSheet::Inactive { parsed_bytes, token_length } => (*parsed_bytes, *token_length),
      };

      // Unminified CSS check (exact Lighthouse `computeCSSTokenLength`: >=5% and >=2048B)
      if parsed_bytes >= 2048 && parsed_bytes > token_length {
        let ratio = (parsed_bytes - token_length) as f64 / parsed_bytes as f64;
        let wasted = (entry.transfer_bytes as f64 * ratio).round() as usize;
        if ratio >= 0.05 && wasted >= 2048 {
          unminified_css.push((entry.label.to_string(), entry.transfer_bytes, wasted, ratio * 100.0));
        }
      }

      if !entry.active {
        sheet_stats.push((entry.label.to_string(), entry.transfer_bytes, parsed_bytes, 0));
        continue;
      }

      let sheet: &ParsedSheet = match &entry.sheet {
        HeldSheet::Owned(s) => s,
        HeldSheet::Shared(s) => s,
        HeldSheet::Inactive { .. } => {
          sheet_stats.push((entry.label.to_string(), entry.transfer_bytes, parsed_bytes, 0));
          continue;
        }
      };

      let sheet_idx = sheet_stats.len().min(u16::MAX as usize) as u16;
      let order_base = order;
      order += sheet.order_count;

      let layer_remap: Vec<u16> = sheet.layer_names.iter().map(|n| layers.rank(n)).collect();
      for imp in &sheet.imports {
        css_imports.push((entry.label.to_string(), imp.clone()));
      }

      let mut mq_active = Vec::with_capacity(sheet.media_queries.len());
      for mq in &sheet.media_queries {
        let parent_ok = mq.parent.is_none_or(|p| mq_active[p as usize]);
        mq_active.push(parent_ok && eval_media_query(&mq.query, opts.viewport_width_px, opts.dark_mode_emulated));
      }
      let is_mq_active = |id: Option<u32>| id.is_none_or(|i| mq_active[i as usize]);

      for ff in &sheet.font_faces {
        if is_mq_active(ff.media_id) {
          font_faces.push(ff.rule.clone());
        }
      }

      let mut sheet_used_bytes = 0usize;
      let mut layer_block_used = vec![false; sheet.layer_blocks.len()];
      let mark_layer_used = |bid: Option<u32>, used: &mut [bool]| {
        let mut cur = bid;
        while let Some(i) = cur {
          let idx = i as usize;
          if used[idx] {
            break;
          }
          used[idx] = true;
          cur = sheet.layer_blocks[idx].parent_block_id;
        }
      };

      // O(|dom_classes|) lookup into cached single-class rules (zero clones!)
      for &cls in &dom_classes {
        if let Some(list) = sheet.simple_classes.get(cls) {
          for sr in list {
            if !is_mq_active(sr.media_id) {
              continue;
            }
            sheet_used_bytes += sr.rule_bytes as usize;
            mark_layer_used(sr.layer_block_id, &mut layer_block_used);
            if !sr.decls.is_empty() {
              let layer_rank = remap_layer(sr.local_layer, &layer_remap);
              simple_classes.entry(cls).or_default().push(ActiveSimpleClassRule {
                decls: &sr.decls,
                order: order_base + sr.local_order,
                layer_rank,
              });
            }
          }
        }
      }

      for pr in &sheet.pseudo_rules {
        if !is_mq_active(pr.media_id) {
          continue;
        }
        let matched = match &pr.target {
          PseudoTarget::Class(cls) => {
            if dom_classes.contains(cls.as_str()) {
              if pr.has_content {
                pseudo_content_classes.insert(cls.clone());
              }
              true
            } else {
              false
            }
          }
          PseudoTarget::Tag(tag) => tag.is_empty() || tag == "*" || dom_tags.contains(tag.as_str()),
        };
        if matched {
          sheet_used_bytes += pr.rule_bytes as usize;
          mark_layer_used(pr.layer_block_id, &mut layer_block_used);
        }
      }

      for ecr in &sheet.empty_complex_rules {
        if !is_mq_active(ecr.media_id) {
          continue;
        }
        if selector_list_possibly_matches(&ecr.selectors, &dom_classes, &dom_tags, &dom_ids, &dom_attrs) {
          sheet_used_bytes += ecr.rule_bytes as usize;
          mark_layer_used(ecr.layer_block_id, &mut layer_block_used);
        }
      }

      for cr in &sheet.complex_rules {
        if !is_mq_active(cr.media_id) {
          continue;
        }
        let layer_rank = remap_layer(cr.local_layer, &layer_remap);
        rules.push(ActiveComplexRule {
          selectors: &cr.selectors,
          decls: &cr.decls,
          order: order_base + cr.local_order,
          layer_rank,
          sheet_idx,
          rule_bytes: cr.rule_bytes,
        });
      }

      for (bid, lb) in sheet.layer_blocks.iter().enumerate() {
        if !is_mq_active(lb.media_id) {
          continue;
        }
        if layer_block_used[bid] {
          sheet_used_bytes += lb.block_bytes;
        } else if lb.has_complex_rules {
          pending_layer_blocks.push((
            sheet_idx,
            lb.block_bytes,
            order_base + lb.local_order_start,
            order_base + lb.local_order_end,
          ));
        }
      }

      // Exact LH `unused-css.js` denominator: full `parsed_bytes` (includes @keyframes, comments, etc.)
      sheet_stats.push((entry.label.to_string(), entry.transfer_bytes, parsed_bytes, sheet_used_bytes));
    }

    // 2) Bucket complex selectors by id / class / tag / attr / root_only (eliminating universal explosion!)
    let mut by_id: HashMap<&str, Vec<(usize, usize)>> = HashMap::new();
    let mut by_class: HashMap<&str, Vec<(usize, usize)>> = HashMap::new();
    let mut by_tag: HashMap<&str, Vec<(usize, usize)>> = HashMap::new();
    let mut by_attr: HashMap<&str, Vec<(usize, usize)>> = HashMap::new();
    let mut root_only: Vec<(usize, usize)> = Vec::new();
    let mut universal: Vec<(usize, usize)> = Vec::new();

    for (r_idx, rule) in rules.iter().enumerate() {
      for (s_idx, sel) in rule.selectors.slice().iter().enumerate() {
        // Check required classes and IDs across the entire selector, including ancestors.
        // Leave nested alternatives and negations to the matcher.
        let unmatchable = sel.iter_raw_match_order().any(|c| match c {
          Component::PseudoElement(_) | Component::NonTSPseudoClass(SimplePseudo::Other) => true,
          Component::Class(cls) => !dom_classes.contains(cls.text.as_str()),
          Component::ID(id) => !dom_ids.contains(id.text.as_str()),
          _ => false,
        });
        if unmatchable {
          continue;
        }
        let mut bucketed = false;
        let mut id_key: Option<&str> = None;
        let mut class_key: Option<&str> = None;
        let mut tag_key: Option<&str> = None;
        let mut attr_key: Option<&str> = None;
        let mut is_root_only = false;

        for comp in sel.iter() {
          match comp {
            Component::ID(id) => {
              id_key = Some(id.text.as_str());
              break;
            }
            Component::Class(cls) if class_key.is_none() => {
              class_key = Some(cls.text.as_str());
            }
            Component::LocalName(ln) if tag_key.is_none() => {
              tag_key = Some(ln.name.text.as_str());
            }
            Component::AttributeInNoNamespace { local_name, .. } if attr_key.is_none() => {
              attr_key = Some(local_name.text.as_str());
            }
            Component::AttributeInNoNamespaceExists { local_name, .. } if attr_key.is_none() => {
              attr_key = Some(local_name.text.as_str());
            }
            Component::Root | Component::NonTSPseudoClass(SimplePseudo::Root) => {
              is_root_only = true;
            }
            Component::Where(list) | Component::Is(list)
              // Unwrap single-branch `:where(.light)` / `:is(.foo)` into class/tag/attr buckets
              if list.slice().len() == 1 => {
                for inner in list.slice()[0].iter() {
                  match inner {
                    Component::Class(cls) if class_key.is_none() => {
                      class_key = Some(cls.text.as_str());
                    }
                    Component::LocalName(ln) if tag_key.is_none() => {
                      tag_key = Some(ln.name.text.as_str());
                    }
                    Component::AttributeInNoNamespace { local_name, .. }
                    | Component::AttributeInNoNamespaceExists { local_name, .. }
                      if attr_key.is_none() =>
                    {
                      attr_key = Some(local_name.text.as_str());
                    }
                    _ => {}
                  }
                }
              }
            _ => {}
          }
        }

        if let Some(k) = id_key {
          by_id.entry(k).or_default().push((r_idx, s_idx));
          bucketed = true;
        } else if let Some(k) = class_key {
          if dom_classes.contains(k) {
            by_class.entry(k).or_default().push((r_idx, s_idx));
          }
          bucketed = true;
        } else if is_root_only {
          root_only.push((r_idx, s_idx));
          bucketed = true;
        } else if let Some(k) = attr_key {
          by_attr.entry(k).or_default().push((r_idx, s_idx));
          bucketed = true;
        } else if let Some(k) = tag_key {
          by_tag.entry(k).or_default().push((r_idx, s_idx));
          bucketed = true;
        }
        if !bucketed {
          universal.push((r_idx, s_idx));
        }
      }
    }

    let n = doc.nodes.len();
    let mut styles = vec![ComputedStyle::default(); n];
    let mut effective_bg = vec![Rgba::WHITE; n];
    let mut has_uncertain_bg = vec![false; n];

    // Parent-chained custom-property storage (ZERO HashMap clones per element!)
    let mut root_vars: HashMap<String, String> = HashMap::new();
    let mut var_overlays: Vec<Vec<(String, String)>> = vec![Vec::new(); n];
    let mut nearest_var_anc: Vec<NodeId> = vec![0; n];

    let mut caches = SelectorCaches::default();
    let mut candidates: Vec<(usize, usize)> = Vec::with_capacity(32);
    let needs_classes = !simple_classes.is_empty() || !by_class.is_empty() || !pseudo_content_classes.is_empty();
    let mut rule_used: Vec<bool> = vec![false; rules.len()];
    let mut ff_pool: Vec<String> = vec![String::new()]; // 0 = unset
    let mut ff_intern: HashMap<String, u32> = HashMap::new();
    let mut used_ff_ids: HashSet<u32> = HashSet::new();
    let mut has_ascii_text = false;
    let mut used_non_ascii_chars: HashSet<u32> = HashSet::new();
    let mut root_font_size = 16.0f64;
    let vw = opts.viewport_width_px;
    let vh = if opts.viewport_height_px > 0.0 { opts.viewport_height_px } else { 823.0 };

    // Traverse in document order (parent is always visited before child!)
    for id in 1..n {
      let Some(el) = doc.element(id) else {
        continue;
      };
      if el.in_head
        || matches!(
          el.tag.as_str(),
          "script" | "style" | "meta" | "link" | "title" | "noscript" | "template"
        )
      {
        continue;
      }

      let parent_id = doc.nodes[id].parent.unwrap_or(0);
      let parent_style = &styles[parent_id];
      let mut st = ComputedStyle {
        display: default_display_for_tag(&el.tag),
        display_none: parent_style.display_none,
        visibility_hidden: parent_style.visibility_hidden,
        opacity_zero: parent_style.opacity_zero,
        opacity: parent_style.opacity,
        is_sr_only: parent_style.is_sr_only,
        color: parent_style.color,
        background_color: Rgba::TRANSPARENT,
        has_bg_image: false,
        text_decoration_underline: parent_style.text_decoration_underline,
        text_decoration_other: parent_style.text_decoration_other,
        has_border_bottom: false,
        has_border_top: false,
        has_outline: false,
        font_size_px: parent_style.font_size_px,
        font_weight: parent_style.font_weight,
        font_style_italic: parent_style.font_style_italic,
        font_family_id: parent_style.font_family_id,
        line_height_px: parent_style.line_height_px,
        line_height_mult: parent_style.line_height_mult,
        explicit_width_px: None,
        explicit_height_px: None,
        min_width_px: None,
        min_height_px: None,
        padding_top: 0.0,
        padding_right: 0.0,
        padding_bottom: 0.0,
        padding_left: 0.0,
        padding_x_px: 0.0,
        padding_y_px: 0.0,
        border_top_px: 0.0,
        border_right_px: 0.0,
        border_bottom_px: 0.0,
        border_left_px: 0.0,
        margin_top: 0.0,
        margin_right: 0.0,
        margin_bottom: 0.0,
        margin_left: 0.0,
        gap_px: 0.0,
        row_gap_px: 0.0,
        col_gap_px: 0.0,
        flex_column: false,
        flex_wrap: false,
        grid_horizontal: false,
        aspect_ratio: None,
        object_fit_non_fill: false,
        overflow_hidden: false,
        clip_zero: false,
        is_out_of_flow: false,
        is_fixed: false,
        is_inline_level: default_inline_level_for_tag(&el.tag),
        width_pct: None,
        height_pct: None,
        max_width_px: None,
        max_height_px: None,
        max_width_pct: None,
        max_height_pct: None,
        width_auto: false,
        height_auto: false,
        margin_left_auto: false,
        margin_right_auto: false,
        flex_grow: 0.0,
        flex_shrink: None,
        justify_content: None,
        has_inset_zero: false,
        has_pseudo_content: false,
        is_icon_font: parent_style.is_icon_font,
        pointer_events_none: parent_style.pointer_events_none,
        image_rendering_pixelated: false,
        css_width_explicit: false,
        css_height_explicit: false,
        css_aspect_ratio_explicit: false,
      };

      // User-agent defaults
      match el.tag.as_str() {
        "a" if el.has_attr("href") => {
          st.color = Rgba { r: 0.0, g: 0.0, b: 238.0, a: 1.0 };
          st.text_decoration_underline = true;
        }
        "h1" => {
          st.font_size_px = 32.0;
          st.font_weight = 700;
        }
        "h2" => {
          st.font_size_px = 24.0;
          st.font_weight = 700;
        }
        "h3" => {
          st.font_size_px = 18.72;
          st.font_weight = 700;
        }
        "strong" | "b" | "th" => st.font_weight = 700,
        _ => {}
      }

      // Collect matching declarations: (important, effective_layer_rank, specificity, order, &Decl)
      let mut matched_rules: Vec<(bool, u16, u32, usize, &Decl)> = Vec::new();

      // The synthetic class participates in matching, but cannot supply pseudo content.
      if el.tag == "html"
        && let Some(synth) = opts.synthetic_root_class
          && let Some(srules) = simple_classes.get(synth) {
            for sr in srules {
              for d in sr.decls.iter() {
                let eff_layer = effective_layer(sr.layer_rank, d.important);
                matched_rules.push((d.important, eff_layer, 1 << 10, sr.order, d));
              }
            }
          }

      // Complex selector candidates from buckets
      candidates.clear();
      candidates.extend_from_slice(&universal);
      if el.tag == "html" {
        candidates.extend_from_slice(&root_only);
        if let Some(synth) = opts.synthetic_root_class
          && let Some(list) = by_class.get(synth) {
            candidates.extend_from_slice(list);
          }
      }
      if let Some(list) = by_tag.get(el.tag.as_str()) {
        candidates.extend_from_slice(list);
      }
      if let Some(el_id) = el.id()
        && let Some(list) = by_id.get(el_id) {
          candidates.extend_from_slice(list);
        }
      // Split the class attribute once for declarations, selector candidates and pseudo content.
      if needs_classes {
        for cls in el.classes() {
          if let Some(srules) = simple_classes.get(cls) {
            for sr in srules {
              for d in sr.decls.iter() {
                let eff_layer = effective_layer(sr.layer_rank, d.important);
                matched_rules.push((d.important, eff_layer, 1 << 10, sr.order, d));
              }
            }
          }
          if let Some(list) = by_class.get(cls) {
            candidates.extend_from_slice(list);
          }
          st.has_pseudo_content |= pseudo_content_classes.contains(cls);
        }
      }
      for (k, _) in &el.attrs {
        if let Some(list) = by_attr.get(k.as_str()) {
          candidates.extend_from_slice(list);
        }
      }

      if !candidates.is_empty() {
        let el_ref = DomElRef {
          doc,
          id,
          synthetic_root_class: opts.synthetic_root_class,
        };
        let mut ctx = MatchingContext::new(
          MatchingMode::Normal,
          None,
          &mut caches,
          QuirksMode::NoQuirks,
          NeedsSelectorFlags::No,
          MatchingForInvalidation::No,
        );
        for &(r_idx, s_idx) in &candidates {
          let rule = &rules[r_idx];
          if rule.decls.is_empty() && rule_used[r_idx] {
            continue;
          }
          let sel = &rule.selectors.slice()[s_idx];
          if matches_selector(sel, 0, None, &el_ref, &mut ctx) {
            rule_used[r_idx] = true;
            if !rule.decls.is_empty() {
              let spec = sel.specificity();
              for d in rule.decls.iter() {
                let eff_layer = effective_layer(rule.layer_rank, d.important);
                matched_rules.push((d.important, eff_layer, spec, rule.order, d));
              }
            }
          }
        }
      }

      // Inline style="" has highest priority
      let inline_decls = el.attr("style").map(parse_inline_style).unwrap_or_default();
      for d in &inline_decls {
        matched_rules.push((d.important, u16::MAX, u32::MAX, usize::MAX, d));
      }

      // Sort by CSS Cascade Level 5: (important, effective_layer_rank, specificity, source_order)
      matched_rules.sort_by_key(|(imp, layer, spec, ord, _)| (*imp, *layer, *spec, *ord));

      // Pass 1: record CSS custom properties into `:root` or local parent-chained overlay
      let mut has_local_vars = false;
      for (_, _, _, _, d) in &matched_rules {
        if let PropKey::Custom(var_name) = &d.prop {
          if el.tag == "html" {
            root_vars.insert(var_name.clone(), d.val.clone());
          } else {
            var_overlays[id].push((var_name.clone(), d.val.clone()));
            has_local_vars = true;
          }
        }
      }
      nearest_var_anc[id] = if has_local_vars {
        id
      } else {
        nearest_var_anc[parent_id]
      };

      // Pass 2: apply tracked properties
      let parent_font = parent_style.font_size_px;
      for (_, _, _, _, d) in &matched_rules {
        let PropKey::Std(prop_id) = d.prop else {
          continue;
        };
        let resolved = resolve_vars_chained(
          &d.val,
          nearest_var_anc[id],
          &root_vars,
          &var_overlays,
          &nearest_var_anc,
          doc,
          0,
        );
        let lower = resolved.trim().to_ascii_lowercase();
        match prop_id {
          PropId::Display => {
            st.display = parse_display(&lower);
            st.is_inline_level = matches!(
              lower.as_str(),
              "inline" | "inline-block" | "inline-flex" | "inline-grid"
            );
            if st.display == DisplayMode::None {
              st.display_none = true;
            } else if !parent_style.display_none {
              st.display_none = false;
            }
          }
          PropId::Visibility => {
            st.visibility_hidden = lower == "hidden" || lower == "collapse";
          }
          PropId::Opacity => {
            if let Ok(op) = lower.parse::<f64>() {
              let clamped = op.clamp(0.0, 1.0);
              st.opacity = parent_style.opacity * clamped;
              if clamped <= 0.001 {
                st.opacity_zero = true;
              } else if !parent_style.opacity_zero {
                st.opacity_zero = false;
              }
            }
          }
          PropId::Color => {
            if lower == "inherit" {
              st.color = parent_style.color;
            } else if lower == "currentcolor" {
              // keep current
            } else if let Some(c) = parse_color(&lower) {
              st.color = c;
            } else if lower.contains("color-mix(")
              || lower.contains("light-dark(")
              || lower.contains("var(")
            {
              st.has_bg_image = true;
            }
          }
          PropId::BackgroundColor => {
            if lower == "inherit" {
              st.background_color = parent_style.background_color;
            } else if lower == "currentcolor" {
              st.background_color = st.color;
            } else if let Some(c) = parse_color(&lower) {
              st.background_color = c;
            } else if lower.contains("color-mix(")
              || lower.contains("light-dark(")
              || lower.contains("var(")
            {
              st.has_bg_image = true;
            }
          }
          PropId::BackgroundImage
            if lower != "none" && !lower.is_empty() => {
              st.has_bg_image = true;
            }
          PropId::Background => {
            if lower.contains("gradient(")
              || lower.contains("url(")
              || lower.contains("light-dark(")
            {
              st.has_bg_image = true;
            } else if let Some(c) = parse_color(&lower) {
              st.background_color = c;
              st.has_bg_image = false;
            } else {
              let mut found = false;
              for tok in split_css_values(&lower) {
                if let Some(c) = parse_color(tok) {
                  st.background_color = c;
                  found = true;
                  break;
                }
              }
              if !found && (lower.contains("var(") || lower.contains("color-mix(")) {
                st.has_bg_image = true;
              }
            }
          }
          PropId::TextDecoration => {
            if lower == "inherit" {
              st.text_decoration_underline = parent_style.text_decoration_underline;
              st.text_decoration_other = parent_style.text_decoration_other;
            } else {
              if lower.contains("underline") {
                st.text_decoration_underline = true;
              } else if lower.contains("none") {
                st.text_decoration_underline = false;
                st.text_decoration_other = false;
              }
              if lower.contains("overline")
                || lower.contains("line-through")
                || lower.contains("dotted")
                || lower.contains("dashed")
                || lower.contains("double")
                || lower.contains("wavy")
              {
                st.text_decoration_other = true;
              }
            }
          }
          PropId::Border => {
            let (w, vis) = parse_border_line(&lower, st.font_size_px, root_font_size, vw, vh);
            st.border_top_px = w;
            st.border_right_px = w;
            st.border_bottom_px = w;
            st.border_left_px = w;
            st.has_border_top = vis;
            st.has_border_bottom = vis;
          }
          PropId::BorderWidth => {
            let vals: Vec<f32> = split_css_values(&lower)
              .into_iter()
              .filter_map(|t| parse_border_width_token(t, st.font_size_px, root_font_size, vw, vh))
              .collect();
            match vals.len() {
              1 => {
                st.border_top_px = vals[0];
                st.border_right_px = vals[0];
                st.border_bottom_px = vals[0];
                st.border_left_px = vals[0];
              }
              2 => {
                st.border_top_px = vals[0];
                st.border_bottom_px = vals[0];
                st.border_right_px = vals[1];
                st.border_left_px = vals[1];
              }
              3 => {
                st.border_top_px = vals[0];
                st.border_right_px = vals[1];
                st.border_left_px = vals[1];
                st.border_bottom_px = vals[2];
              }
              4 => {
                st.border_top_px = vals[0];
                st.border_right_px = vals[1];
                st.border_bottom_px = vals[2];
                st.border_left_px = vals[3];
              }
              _ => {}
            }
            st.has_border_top = st.border_top_px > 0.0;
            st.has_border_bottom = st.border_bottom_px > 0.0;
          }
          PropId::BorderTop => {
            let (w, vis) = parse_border_line(&lower, st.font_size_px, root_font_size, vw, vh);
            st.border_top_px = w;
            st.has_border_top = vis;
          }
          PropId::BorderRight => {
            let (w, _) = parse_border_line(&lower, st.font_size_px, root_font_size, vw, vh);
            st.border_right_px = w;
          }
          PropId::BorderBottom => {
            let (w, vis) = parse_border_line(&lower, st.font_size_px, root_font_size, vw, vh);
            st.border_bottom_px = w;
            st.has_border_bottom = vis;
          }
          PropId::BorderLeft => {
            let (w, _) = parse_border_line(&lower, st.font_size_px, root_font_size, vw, vh);
            st.border_left_px = w;
          }
          PropId::Outline => {
            let (_, vis) = parse_border_line(&lower, st.font_size_px, root_font_size, vw, vh);
            st.has_outline = vis;
          }
          PropId::FontSize => {
            if let Some(px) = parse_font_length_px(&lower, parent_font, root_font_size, vw, vh) {
              st.font_size_px = px;
            }
          }
          PropId::FontWeight => {
            st.font_weight = match lower.as_str() {
              "bold" | "bolder" => 700,
              "normal" | "lighter" => 400,
              _ => lower.parse::<u16>().unwrap_or(st.font_weight),
            };
          }
          PropId::FontStyle => {
            st.font_style_italic = if lower == "inherit" {
              parent_style.font_style_italic
            } else {
              lower.starts_with("italic") || lower.starts_with("oblique")
            };
          }
          PropId::FontFamily => {
            if lower == "inherit" {
              st.font_family_id = parent_style.font_family_id;
              st.is_icon_font = parent_style.is_icon_font;
            } else if !matches!(lower.as_str(), "initial" | "unset" | "revert" | "") {
              let key = resolved.trim().to_string();
              let fid = if let Some(&existing) = ff_intern.get(&key) {
                existing
              } else {
                let next = ff_pool.len() as u32;
                ff_pool.push(key.clone());
                ff_intern.insert(key, next);
                next
              };
              st.font_family_id = fid;
              st.is_icon_font = is_icon_font_family(&lower);
            }
          }
          PropId::Font => {
            if let Some(fam) = extract_font_shorthand_family(resolved.trim()) {
              let key = fam.to_string();
              let fid = if let Some(&existing) = ff_intern.get(&key) {
                existing
              } else {
                let next = ff_pool.len() as u32;
                ff_pool.push(key.clone());
                ff_intern.insert(key, next);
                next
              };
              st.font_family_id = fid;
              st.is_icon_font = is_icon_font_family(&fam.to_ascii_lowercase());
            }
          }
          PropId::LineHeight => {
            if let Ok(mult) = lower.parse::<f64>() {
              st.line_height_mult = Some(mult);
              st.line_height_px = Some(mult * st.font_size_px);
            } else if let Some((val, is_len)) = eval_calc_or_length(&lower, st.font_size_px, root_font_size, vw, vh, true) {
              if is_len {
                st.line_height_mult = None;
                st.line_height_px = Some(val);
              } else {
                st.line_height_mult = Some(val);
                st.line_height_px = Some(val * st.font_size_px);
              }
            }
          }
          PropId::Width => {
            st.css_width_explicit =
              !lower.is_empty() && !matches!(lower.as_str(), "auto" | "initial" | "unset" | "inherit");
            match parse_box_dim(&lower, st.font_size_px, root_font_size, vw, vh) {
              Some(BoxDim::Px(px)) => {
                st.explicit_width_px = Some(px);
                st.width_pct = None;
                st.width_auto = false;
              }
              Some(BoxDim::Percent(p)) => {
                st.explicit_width_px = None;
                st.width_pct = Some(p);
                st.width_auto = false;
              }
              Some(BoxDim::Auto) => {
                st.explicit_width_px = None;
                st.width_pct = None;
                st.width_auto = true;
              }
              None => {}
            }
          }
          PropId::Height => {
            st.css_height_explicit =
              !lower.is_empty() && !matches!(lower.as_str(), "auto" | "initial" | "unset" | "inherit");
            match parse_box_dim(&lower, st.font_size_px, root_font_size, vw, vh) {
              Some(BoxDim::Px(px)) => {
                st.explicit_height_px = Some(px);
                st.height_pct = None;
                st.height_auto = false;
              }
              Some(BoxDim::Percent(p)) => {
                st.explicit_height_px = None;
                st.height_pct = Some(p);
                st.height_auto = false;
              }
              Some(BoxDim::Auto) => {
                st.explicit_height_px = None;
                st.height_pct = None;
                st.height_auto = true;
              }
              None => {}
            }
          }
          PropId::MinWidth => {
            if matches!(lower.as_str(), "auto" | "none" | "initial" | "unset") {
              st.min_width_px = None;
            } else if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.min_width_px = Some(px);
            }
          }
          PropId::MinHeight => {
            if matches!(lower.as_str(), "auto" | "none" | "initial" | "unset") {
              st.min_height_px = None;
            } else if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.min_height_px = Some(px);
            }
          }
          PropId::MaxWidth => {
            if matches!(lower.as_str(), "none" | "auto" | "initial" | "unset" | "revert") {
              st.max_width_px = None;
              st.max_width_pct = None;
            } else if let Some(p) = parse_pct(&lower) {
              st.max_width_px = None;
              st.max_width_pct = Some(p);
            } else if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.max_width_px = Some(px);
              st.max_width_pct = None;
            }
          }
          PropId::MaxHeight => {
            if matches!(lower.as_str(), "none" | "auto" | "initial" | "unset" | "revert") {
              st.max_height_px = None;
              st.max_height_pct = None;
            } else if let Some(p) = parse_pct(&lower) {
              st.max_height_px = None;
              st.max_height_pct = Some(p);
            } else if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.max_height_px = Some(px);
              st.max_height_pct = None;
            }
          }
          PropId::Padding => {
            let vals: Vec<f64> = split_css_values(&lower)
              .into_iter()
              .filter_map(|t| parse_box_length_px(t, st.font_size_px, root_font_size, vw, vh))
              .collect();
            match vals.len() {
              1 => {
                st.padding_top = vals[0];
                st.padding_right = vals[0];
                st.padding_bottom = vals[0];
                st.padding_left = vals[0];
              }
              2 => {
                st.padding_top = vals[0];
                st.padding_bottom = vals[0];
                st.padding_right = vals[1];
                st.padding_left = vals[1];
              }
              3 => {
                st.padding_top = vals[0];
                st.padding_right = vals[1];
                st.padding_left = vals[1];
                st.padding_bottom = vals[2];
              }
              4 => {
                st.padding_top = vals[0];
                st.padding_right = vals[1];
                st.padding_bottom = vals[2];
                st.padding_left = vals[3];
              }
              _ => {}
            }
          }
          PropId::PaddingTop => {
            if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.padding_top = px;
            }
          }
          PropId::PaddingBottom => {
            if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.padding_bottom = px;
            }
          }
          PropId::PaddingLeft => {
            if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.padding_left = px;
            }
          }
          PropId::PaddingRight => {
            if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.padding_right = px;
            }
          }
          PropId::PaddingInline => {
            let vals: Vec<f64> = split_css_values(&lower)
              .into_iter()
              .filter_map(|t| parse_box_length_px(t, st.font_size_px, root_font_size, vw, vh))
              .collect();
            if vals.len() == 1 {
              st.padding_left = vals[0];
              st.padding_right = vals[0];
            } else if vals.len() >= 2 {
              st.padding_left = vals[0];
              st.padding_right = vals[1];
            }
          }
          PropId::PaddingBlock => {
            let vals: Vec<f64> = split_css_values(&lower)
              .into_iter()
              .filter_map(|t| parse_box_length_px(t, st.font_size_px, root_font_size, vw, vh))
              .collect();
            if vals.len() == 1 {
              st.padding_top = vals[0];
              st.padding_bottom = vals[0];
            } else if vals.len() >= 2 {
              st.padding_top = vals[0];
              st.padding_bottom = vals[1];
            }
          }
          PropId::Margin => {
            let toks = split_css_values(&lower);
            let vals: Vec<Option<f32>> = toks
              .into_iter()
              .filter_map(|t| {
                if t == "auto" {
                  Some(None)
                } else {
                  parse_box_length_px(t, st.font_size_px, root_font_size, vw, vh).map(|v| Some(v as f32))
                }
              })
              .collect();
            match vals.len() {
              1 => {
                st.margin_top = vals[0].unwrap_or(0.0);
                st.margin_bottom = vals[0].unwrap_or(0.0);
                st.margin_left = vals[0].unwrap_or(0.0);
                st.margin_right = vals[0].unwrap_or(0.0);
                st.margin_left_auto = vals[0].is_none();
                st.margin_right_auto = vals[0].is_none();
              }
              2 => {
                st.margin_top = vals[0].unwrap_or(0.0);
                st.margin_bottom = vals[0].unwrap_or(0.0);
                st.margin_right = vals[1].unwrap_or(0.0);
                st.margin_left = vals[1].unwrap_or(0.0);
                st.margin_left_auto = vals[1].is_none();
                st.margin_right_auto = vals[1].is_none();
              }
              3 => {
                st.margin_top = vals[0].unwrap_or(0.0);
                st.margin_right = vals[1].unwrap_or(0.0);
                st.margin_left = vals[1].unwrap_or(0.0);
                st.margin_left_auto = vals[1].is_none();
                st.margin_right_auto = vals[1].is_none();
                st.margin_bottom = vals[2].unwrap_or(0.0);
              }
              4 => {
                st.margin_top = vals[0].unwrap_or(0.0);
                st.margin_right = vals[1].unwrap_or(0.0);
                st.margin_right_auto = vals[1].is_none();
                st.margin_bottom = vals[2].unwrap_or(0.0);
                st.margin_left = vals[3].unwrap_or(0.0);
                st.margin_left_auto = vals[3].is_none();
              }
              _ => {}
            }
          }
          PropId::MarginTop => {
            if lower == "auto" {
              st.margin_top = 0.0;
            } else if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.margin_top = px as f32;
            }
          }
          PropId::MarginBottom => {
            if lower == "auto" {
              st.margin_bottom = 0.0;
            } else if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.margin_bottom = px as f32;
            }
          }
          PropId::MarginLeft => {
            if lower == "auto" {
              st.margin_left = 0.0;
              st.margin_left_auto = true;
            } else if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.margin_left = px as f32;
              st.margin_left_auto = false;
            }
          }
          PropId::MarginRight => {
            if lower == "auto" {
              st.margin_right = 0.0;
              st.margin_right_auto = true;
            } else if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.margin_right = px as f32;
              st.margin_right_auto = false;
            }
          }
          PropId::MarginInline => {
            let vals: Vec<Option<f32>> = split_css_values(&lower)
              .into_iter()
              .filter_map(|t| {
                if t == "auto" {
                  Some(None)
                } else {
                  parse_box_length_px(t, st.font_size_px, root_font_size, vw, vh).map(|v| Some(v as f32))
                }
              })
              .collect();
            if vals.len() == 1 {
              st.margin_left = vals[0].unwrap_or(0.0);
              st.margin_right = vals[0].unwrap_or(0.0);
              st.margin_left_auto = vals[0].is_none();
              st.margin_right_auto = vals[0].is_none();
            } else if vals.len() >= 2 {
              st.margin_left = vals[0].unwrap_or(0.0);
              st.margin_left_auto = vals[0].is_none();
              st.margin_right = vals[1].unwrap_or(0.0);
              st.margin_right_auto = vals[1].is_none();
            }
          }
          PropId::MarginBlock => {
            let vals: Vec<f32> = split_css_values(&lower)
              .into_iter()
              .filter_map(|t| {
                if t == "auto" {
                  Some(0.0)
                } else {
                  parse_box_length_px(t, st.font_size_px, root_font_size, vw, vh).map(|v| v as f32)
                }
              })
              .collect();
            if vals.len() == 1 {
              st.margin_top = vals[0];
              st.margin_bottom = vals[0];
            } else if vals.len() >= 2 {
              st.margin_top = vals[0];
              st.margin_bottom = vals[1];
            }
          }
          PropId::Gap => {
            let vals: Vec<f64> = split_css_values(&lower)
              .into_iter()
              .filter_map(|t| parse_box_length_px(t, st.font_size_px, root_font_size, vw, vh))
              .collect();
            if vals.len() == 1 {
              st.gap_px = vals[0];
              st.row_gap_px = vals[0];
              st.col_gap_px = vals[0];
            } else if vals.len() >= 2 {
              st.row_gap_px = vals[0];
              st.col_gap_px = vals[1];
              st.gap_px = vals[0].max(vals[1]);
            }
          }
          PropId::RowGap => {
            if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.row_gap_px = px;
              st.gap_px = st.gap_px.max(px);
            }
          }
          PropId::ColumnGap => {
            if let Some(px) = parse_box_length_px(&lower, st.font_size_px, root_font_size, vw, vh) {
              st.col_gap_px = px;
              st.gap_px = st.gap_px.max(px);
            }
          }
          PropId::Flex => {
            if lower == "none" {
              st.flex_grow = 0.0;
              st.flex_shrink = Some(0.0);
            } else if lower == "auto" {
              st.flex_grow = 1.0;
              st.flex_shrink = Some(1.0);
            } else if lower == "initial" {
              st.flex_grow = 0.0;
              st.flex_shrink = Some(1.0);
            } else {
              let toks = split_css_values(&lower);
              if let Some(g) = toks.first().and_then(|t| t.parse::<f32>().ok()) {
                st.flex_grow = g.max(0.0);
                if let Some(sh) = toks.get(1).and_then(|t| t.parse::<f32>().ok()) {
                  st.flex_shrink = Some(sh.max(0.0));
                } else {
                  st.flex_shrink = Some(1.0);
                }
              }
            }
          }
          PropId::FlexDirection => {
            st.flex_column = lower.starts_with("column");
          }
          PropId::FlexWrap => {
            st.flex_wrap = matches!(lower.as_str(), "wrap" | "wrap-reverse");
          }
          PropId::FlexGrow => {
            if let Ok(g) = lower.parse::<f32>() {
              st.flex_grow = g.max(0.0);
            }
          }
          PropId::FlexShrink => {
            if let Ok(sh) = lower.parse::<f32>() {
              st.flex_shrink = Some(sh.max(0.0));
            }
          }
          PropId::JustifyContent => {
            st.justify_content = match lower.as_str() {
              "space-between" => Some(JustifyContentMode::SpaceBetween),
              "space-around" => Some(JustifyContentMode::SpaceAround),
              "space-evenly" => Some(JustifyContentMode::SpaceEvenly),
              "center" => Some(JustifyContentMode::Center),
              "flex-end" | "end" | "right" => Some(JustifyContentMode::End),
              "flex-start" | "start" | "left" => Some(JustifyContentMode::Start),
              _ => st.justify_content,
            };
          }
          PropId::GridAutoFlow
            if lower.contains("column") => {
              st.grid_horizontal = true;
            }
          PropId::GridTemplateColumns => {
            // Multi-column grid (`repeat(N, ...)` or 2+ track tokens) lays out children horizontally
            let toks = split_css_values(&lower);
            if toks.len() >= 2
              || (lower.starts_with("repeat(") && !lower.starts_with("repeat(1,") && !lower.starts_with("repeat(1 "))
            {
              st.grid_horizontal = true;
            }
          }
          PropId::AspectRatio => {
            if matches!(lower.as_str(), "auto" | "initial" | "unset" | "inherit") {
              st.aspect_ratio = None;
              st.css_aspect_ratio_explicit = false;
            } else if !lower.is_empty() {
              st.css_aspect_ratio_explicit = true;
              if let Some((a, b)) = lower.split_once('/') {
                if let (Ok(w), Ok(h)) = (a.trim().parse::<f64>(), b.trim().parse::<f64>())
                  && h > 0.0 {
                    st.aspect_ratio = Some(w / h);
                  }
              } else if let Ok(r) = lower.parse::<f64>()
                && r > 0.0 {
                  st.aspect_ratio = Some(r);
                }
            }
          }
          PropId::ObjectFit => {
            st.object_fit_non_fill = matches!(lower.as_str(), "cover" | "contain" | "scale-down" | "none");
          }
          PropId::Overflow => {
            st.overflow_hidden = lower.contains("hidden") || lower.contains("clip");
          }
          PropId::Clip
            if (lower.contains("rect(0") || lower.contains("rect(1px")) => {
              st.clip_zero = true;
            }
          PropId::ClipPath
            if (lower.contains("inset(50%)") || lower.contains("inset(100%)") || lower.contains("circle(0")) => {
              st.clip_zero = true;
            }
          PropId::Position => {
            st.is_fixed = lower == "fixed";
            st.is_out_of_flow = st.is_fixed || lower == "absolute";
          }
          PropId::Inset
            if (lower == "0" || lower == "0px") => {
              st.has_inset_zero = true;
            }
          PropId::PointerEvents => {
            st.pointer_events_none = lower == "none";
          }
          PropId::ImageRendering => {
            st.image_rendering_pixelated = matches!(lower.as_str(), "pixelated" | "crisp-edges" | "-webkit-optimize-contrast");
          }
          _ => {}
        }
      }

      if el.tag == "html" && st.font_size_px > 0.0 {
        root_font_size = st.font_size_px;
      }

      // Pre-hydration anti-flicker CSS (`.anti-flicker`, `body:not(.is-ready)`) hides the whole document
      // until inline/defer JS removes the class; don't mark every element invisible in SSR!
      if matches!(el.tag.as_str(), "html" | "body") && doc.element_count > 10 {
        if st.visibility_hidden {
          st.visibility_hidden = false;
        }
        if st.opacity_zero {
          st.opacity_zero = false;
          st.opacity = 1.0;
        }
      }

      // Sync aggregate padding & unitless line-height against final font_size_px
      st.padding_x_px = st.padding_left + st.padding_right;
      st.padding_y_px = st.padding_top + st.padding_bottom;
      if let Some(mult) = st.line_height_mult {
        st.line_height_px = Some(mult * st.font_size_px);
      }

      // Track actually-used font families & rendered Unicode codepoints for exact `font-display-insight`
      if !st.display_none && !doc.is_dom_hidden(id) {
        let mut has_text = false;
        for child in doc.children(id) {
          if let Some(txt) = doc.nodes[child].as_text() {
            for ch in txt.chars() {
              if !ch.is_whitespace() {
                has_text = true;
                let cp = ch as u32;
                if (0x21..=0x7E).contains(&cp) {
                  has_ascii_text = true;
                } else if cp > 0x7E && used_non_ascii_chars.len() < 4096 {
                  used_non_ascii_chars.insert(cp);
                }
              }
            }
          }
        }
        let is_text_bearing = has_text
          || matches!(el.tag.as_str(), "textarea" | "select" | "button")
          || (el.tag == "input" && !el.attr("type").is_some_and(|t| t.eq_ignore_ascii_case("hidden")))
          || st.has_pseudo_content;
        if is_text_bearing && st.font_family_id != 0 {
          used_ff_ids.insert(st.font_family_id);
        }
      }

      // Detect `.sr-only` / visually-hidden / collapsed `max-height: 0; overflow: hidden` panels
      if st.clip_zero
        || (st.overflow_hidden
          && ((st.explicit_width_px.is_some_and(|w| w <= 1.0) && st.explicit_height_px.is_some_and(|h| h <= 1.0))
            || st.explicit_width_px.is_some_and(|w| w <= 0.5)
            || st.explicit_height_px.is_some_and(|h| h <= 0.5)
            || st.max_height_px.is_some_and(|h| h <= 0.5)
            || st.max_width_px.is_some_and(|w| w <= 0.5)))
        || el.has_class("sr-only")
        || el.has_class("visually-hidden")
        || el.has_class("screen-reader-only")
        || el.has_class("visuallyhidden")
      {
        st.is_sr_only = true;
      }

      // Compute composited effective background over parent
      let p_bg = effective_bg[parent_id];
      effective_bg[id] = st.background_color.composite_over(p_bg);
      has_uncertain_bg[id] = if st.has_bg_image {
        true
      } else if st.background_color.a >= 0.999 {
        false
      } else {
        has_uncertain_bg[parent_id]
      };

      // If page has a JS theme-toggle script and we couldn't synthesize a root class,
      // don't falsely fail contrast when custom theme vars may flip dark/light!
      if opts.has_theme_toggle_script && opts.synthetic_root_class.is_none() && el.tag == "body" {
        has_uncertain_bg[id] = true;
      }

      styles[id] = st;
    }

    // Aggregate matched complex rules & pending `@layer` blocks into per-sheet unused-css-rules stats
    for (r_idx, rule) in rules.iter().enumerate() {
      if rule_used[r_idx]
        && let Some(entry) = sheet_stats.get_mut(rule.sheet_idx as usize) {
          entry.3 += rule.rule_bytes as usize;
        }
    }
    for (s_idx, block_bytes, ord_start, ord_end) in pending_layer_blocks {
      if rules
        .iter()
        .enumerate()
        .any(|(i, r)| rule_used[i] && r.order >= ord_start && r.order < ord_end)
        && let Some(entry) = sheet_stats.get_mut(s_idx as usize) {
          entry.3 += block_bytes;
        }
    }

    // Expand interned used font families (stopping at CSS generic families since they satisfy normal glyphs)
    let mut used_font_families: HashSet<String> = HashSet::new();
    for fid in used_ff_ids {
      if let Some(raw_list) = ff_pool.get(fid as usize) {
        for part in raw_list.split(',') {
          let fam = part.trim().trim_matches(|c| c == '"' || c == '\'').to_ascii_lowercase();
          if matches!(
            fam.as_str(),
            "sans-serif" | "serif" | "monospace" | "cursive" | "fantasy" | "system-ui"
              | "ui-sans-serif" | "ui-serif" | "ui-monospace" | "ui-rounded" | "emoji"
              | "math" | "fangsong"
          ) {
            break;
          }
          if !fam.is_empty() && !fam.contains("var(") {
            used_font_families.insert(fam);
          }
        }
      }
    }

    let mut unused_css: Vec<UnusedCssEntry> = Vec::new();
    for (label, transfer_bytes, total_rule_bytes, used_rule_bytes) in sheet_stats {
      if total_rule_bytes < 2048 || transfer_bytes == 0 {
        continue;
      }
      let used_clamped = used_rule_bytes.min(total_rule_bytes);
      let unused_ratio = (total_rule_bytes - used_clamped) as f64 / total_rule_bytes as f64;
      let wasted_bytes = (transfer_bytes as f64 * unused_ratio).round() as usize;
      if wasted_bytes > 10_240 {
        unused_css.push(UnusedCssEntry {
          url: label,
          total_bytes: transfer_bytes,
          wasted_bytes,
          wasted_percent: (unused_ratio * 1000.0).round() / 10.0,
        });
      }
    }
    unused_css.sort_by_key(|b| std::cmp::Reverse(b.wasted_bytes));

    StyleEngine {
      styles,
      font_faces,
      effective_bg,
      has_uncertain_bg,
      unminified_css,
      unused_css,
      css_imports,
      used_font_families,
      has_ascii_text,
      used_non_ascii_chars,
      #[cfg(feature = "css-cache")]
      cache_warnings,
      enabled: true,
    }
  }

  #[inline]
  fn effective_layer(rank: u16, important: bool) -> u16 {
    if important {
      u16::MAX - rank
    } else {
      rank
    }
  }

  fn lookup_var<'a>(
    name: &str,
    mut anc: NodeId,
    root_vars: &'a HashMap<String, String>,
    overlays: &'a [Vec<(String, String)>],
    nearest_var_anc: &[NodeId],
    doc: &Document,
  ) -> Option<&'a str> {
    while anc != 0 {
      for (k, v) in overlays[anc].iter().rev() {
        if k == name {
          return Some(v.as_str());
        }
      }
      let p = doc.nodes[anc].parent.unwrap_or(0);
      anc = nearest_var_anc[p];
    }
    root_vars.get(name).map(|s| s.as_str())
  }

  fn resolve_vars_chained<'a>(
    val: &'a str,
    anc: NodeId,
    root_vars: &HashMap<String, String>,
    overlays: &[Vec<(String, String)>],
    nearest_var_anc: &[NodeId],
    doc: &Document,
    depth: u8,
  ) -> Cow<'a, str> {
    if depth >= 5 || !val.contains("var(") {
      return Cow::Borrowed(val);
    }
    let mut out = String::with_capacity(val.len());
    let mut rest = val;
    while let Some(idx) = rest.find("var(") {
      out.push_str(&rest[..idx]);
      let after = &rest[idx + 4..];
      let mut paren_depth = 1usize;
      let mut end_idx = None;
      for (i, ch) in after.char_indices() {
        match ch {
          '(' => paren_depth += 1,
          ')' => {
            paren_depth -= 1;
            if paren_depth == 0 {
              end_idx = Some(i);
              break;
            }
          }
          _ => {}
        }
      }
      let Some(end) = end_idx else {
        out.push_str(&rest[idx..]);
        return Cow::Owned(out);
      };
      let inner = &after[..end];
      let (var_name, fallback) = match inner.split_once(',') {
        Some((n, f)) => (n.trim(), Some(f.trim())),
        None => (inner.trim(), None),
      };
      if let Some(resolved) = lookup_var(var_name, anc, root_vars, overlays, nearest_var_anc, doc) {
        out.push_str(&resolve_vars_chained(
          resolved,
          anc,
          root_vars,
          overlays,
          nearest_var_anc,
          doc,
          depth + 1,
        ));
      } else if let Some(fb) = fallback {
        out.push_str(&resolve_vars_chained(
          fb,
          anc,
          root_vars,
          overlays,
          nearest_var_anc,
          doc,
          depth + 1,
        ));
      } else {
        // Preserve unresolved var() so callers know color wasn't resolved
        out.push_str("var(");
        out.push_str(inner);
        out.push(')');
      }
      rest = &after[end + 1..];
    }
    out.push_str(rest);
    Cow::Owned(out)
  }

  fn parse_display(lower: &str) -> DisplayMode {
    match lower {
      "none" => DisplayMode::None,
      "flex" | "inline-flex" => DisplayMode::Flex,
      "grid" | "inline-grid" => DisplayMode::Grid,
      "inline" => DisplayMode::Inline,
      "inline-block" => DisplayMode::InlineBlock,
      _ => DisplayMode::Block,
    }
  }

  fn default_display_for_tag(tag: &str) -> DisplayMode {
    match tag {
      "span" | "a" | "strong" | "em" | "b" | "i" | "code" | "small" | "label" | "abbr"
      | "time" | "sub" | "sup" | "br" | "wbr" => DisplayMode::Inline,
      "button" | "input" | "select" | "img" | "svg" => DisplayMode::InlineBlock,
      _ => DisplayMode::Block,
    }
  }

  fn default_inline_level_for_tag(tag: &str) -> bool {
    matches!(default_display_for_tag(tag), DisplayMode::Inline | DisplayMode::InlineBlock)
  }

  fn is_icon_font_family(lower: &str) -> bool {
    lower.contains("material icons")
      || lower.contains("material symbols")
      || lower.contains("google symbols")
      || lower.contains("google material icons")
      || lower.contains("icomoon")
      || lower.contains("font awesome")
      || lower.contains("fontawesome")
      || lower.contains("glyphicons")
      || lower.contains("dashicons")
  }

  /// Split CSS value list on ASCII whitespace ONLY at parenthesis depth 0
  /// (so `calc(0.25rem * 2) calc(0.25rem * 4)` splits into 2 intact `calc(...)` tokens!).
  fn split_css_values(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0usize;
    let mut start: Option<usize> = None;
    for (i, ch) in s.char_indices() {
      match ch {
        '(' => {
          if start.is_none() {
            start = Some(i);
          }
          depth += 1;
        }
        ')' => {
          depth = depth.saturating_sub(1);
        }
        c if c.is_ascii_whitespace() && depth == 0 => {
          if let Some(st) = start.take() {
            out.push(&s[st..i]);
          }
        }
        _ => {
          if start.is_none() {
            start = Some(i);
          }
        }
      }
    }
    if let Some(st) = start {
      out.push(&s[st..]);
    }
    out
  }

  fn extract_font_shorthand_family(raw: &str) -> Option<&str> {
    let mut seen_size = false;
    let mut offset = 0usize;
    for part in raw.split_ascii_whitespace() {
      if let Some(rel) = raw[offset..].find(part) {
        let abs = offset + rel;
        if seen_size {
          return Some(raw[abs..].trim());
        }
        let lower = part.to_ascii_lowercase();
        let is_size = lower.as_bytes().first().is_some_and(|b| b.is_ascii_digit())
          || matches!(
            lower.split('/').next().unwrap_or(""),
            "xx-small" | "x-small" | "small" | "medium" | "large" | "x-large" | "xx-large"
          );
        if is_size {
          seen_size = true;
        }
        offset = abs + part.len();
      }
    }
    None
  }

  #[derive(Clone, Copy)]
  enum BoxDim {
    Auto,
    Px(f64),
    Percent(f32),
  }

  fn parse_pct(s: &str) -> Option<f32> {
    let v = s.trim().strip_suffix('%')?.trim().parse::<f32>().ok()?;
    Some(v / 100.0)
  }

  fn parse_box_dim(s: &str, font_px: f64, root_font: f64, vw: f64, vh: f64) -> Option<BoxDim> {
    let t = s.trim();
    if matches!(t, "auto" | "initial" | "unset" | "revert" | "fit-content" | "max-content" | "min-content") {
      return Some(BoxDim::Auto);
    }
    if let Some(p) = parse_pct(t) {
      return Some(BoxDim::Percent(p));
    }
    parse_box_length_px(t, font_px, root_font, vw, vh).map(BoxDim::Px)
  }

  fn split_top_level_commas(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (i, ch) in s.char_indices() {
      match ch {
        '(' => depth += 1,
        ')' => depth = depth.saturating_sub(1),
        ',' if depth == 0 => {
          out.push(s[start..i].trim());
          start = i + 1;
        }
        _ => {}
      }
    }
    out.push(s[start..].trim());
    out
  }

  /// Font-size & line-height length parser (allows `%` of `parent_font`).
  fn parse_font_length_px(s: &str, parent_font: f64, root_font: f64, vw: f64, vh: f64) -> Option<f64> {
    let t = s.trim();
    if let Some(v) = t.strip_suffix('%') {
      return Some(v.trim().parse::<f64>().ok()? * parent_font / 100.0);
    }
    parse_box_length_px(t, parent_font, root_font, vw, vh)
  }

  /// Box-model length parser (`width`, `height`, `padding`, `margin`, `gap`, `min-*`, `max-*`):
  /// NEVER treats `%` as `% of font-size`! Supports `px`, `rem`, `em`, `pt`, `vw`/`vh` variants,
  /// `calc(...)`, `min(...)`, `max(...)`, and `clamp(...)`.
  fn parse_box_length_px(s: &str, font_px: f64, root_font: f64, vw: f64, vh: f64) -> Option<f64> {
    let (val, is_len) = eval_calc_or_length(s, font_px, root_font, vw, vh, false)?;
    if is_len || val == 0.0 {
      Some(val)
    } else {
      None
    }
  }

  fn eval_calc_or_length(
    s: &str,
    font_px: f64,
    root_font: f64,
    vw: f64,
    vh: f64,
    allow_pct_as_font: bool,
  ) -> Option<(f64, bool)> {
    let t = s.trim();
    if t.is_empty() || t.contains("var(") {
      return None;
    }
    if let Some(inner) = t.strip_prefix("clamp(").and_then(|r| r.strip_suffix(')')) {
      let args = split_top_level_commas(inner);
      if args.len() == 3 {
        let lo = parse_box_length_px(args[0], font_px, root_font, vw, vh)?;
        let hi = parse_box_length_px(args[2], font_px, root_font, vw, vh)?;
        let pref = if let Some(p) = parse_pct(args[1]) {
          (p as f64) * vw
        } else {
          parse_box_length_px(args[1], font_px, root_font, vw, vh).unwrap_or(lo)
        };
        return Some((pref.clamp(lo.min(hi), lo.max(hi)), true));
      }
      return None;
    }
    if let Some(inner) = t.strip_prefix("min(").and_then(|r| r.strip_suffix(')')) {
      let mut best: Option<f64> = None;
      for arg in split_top_level_commas(inner) {
        if let Some(v) = parse_box_length_px(arg, font_px, root_font, vw, vh) {
          best = Some(best.map_or(v, |b| b.min(v)));
        }
      }
      return best.map(|v| (v, true));
    }
    if let Some(inner) = t.strip_prefix("max(").and_then(|r| r.strip_suffix(')')) {
      let mut best: Option<f64> = None;
      for arg in split_top_level_commas(inner) {
        if let Some(v) = parse_box_length_px(arg, font_px, root_font, vw, vh) {
          best = Some(best.map_or(v, |b| b.max(v)));
        }
      }
      return best.map(|v| (v, true));
    }
    if let Some(inner) = t.strip_prefix("calc(").and_then(|r| r.strip_suffix(')')) {
      let mut p = CalcParser { s: inner.as_bytes(), pos: 0, font_px, root_font, vw, vh, allow_pct_as_font };
      let res = p.parse_add_sub()?;
      p.skip_ws();
      return if p.pos == p.s.len() { Some(res) } else { None };
    }
    parse_unit_atom(t, font_px, root_font, vw, vh, allow_pct_as_font)
  }

  fn parse_unit_atom(
    t: &str,
    font_px: f64,
    root_font: f64,
    vw: f64,
    vh: f64,
    allow_pct_as_font: bool,
  ) -> Option<(f64, bool)> {
    let t = t.trim();
    if t == "0" {
      return Some((0.0, true));
    }
    if let Some(v) = t.strip_suffix("px") {
      Some((v.trim().parse::<f64>().ok()?, true))
    } else if let Some(v) = t.strip_suffix("rem") {
      Some((v.trim().parse::<f64>().ok()? * root_font, true))
    } else if let Some(v) = t.strip_suffix("em") {
      Some((v.trim().parse::<f64>().ok()? * font_px, true))
    } else if let Some(v) = t.strip_suffix("pt") {
      Some((v.trim().parse::<f64>().ok()? * 1.3333333, true))
    } else if let Some(v) = t
      .strip_suffix("svw")
      .or_else(|| t.strip_suffix("dvw"))
      .or_else(|| t.strip_suffix("lvw"))
      .or_else(|| t.strip_suffix("vw"))
    {
      Some((v.trim().parse::<f64>().ok()? * vw / 100.0, true))
    } else if let Some(v) = t
      .strip_suffix("svh")
      .or_else(|| t.strip_suffix("dvh"))
      .or_else(|| t.strip_suffix("lvh"))
      .or_else(|| t.strip_suffix("vh"))
    {
      Some((v.trim().parse::<f64>().ok()? * vh / 100.0, true))
    } else if let Some(v) = t.strip_suffix('%') {
      if allow_pct_as_font {
        Some((v.trim().parse::<f64>().ok()? * font_px / 100.0, true))
      } else {
        None
      }
    } else if let Ok(n) = t.parse::<f64>() {
      Some((n, false))
    } else {
      None
    }
  }

  /// Recursive-descent CSS `calc(...)` evaluator supporting nested parens, nested `calc(...)`,
  /// `+`/`-`/`*`/`/`, unary `-`, and Tailwind v4 expressions like `calc((.25rem * 4) * (1 - 0))`
  /// and `calc(1.25 / .875)`.
  struct CalcParser<'a> {
    s: &'a [u8],
    pos: usize,
    font_px: f64,
    root_font: f64,
    vw: f64,
    vh: f64,
    allow_pct_as_font: bool,
  }

  impl<'a> CalcParser<'a> {
    fn skip_ws(&mut self) {
      while self.pos < self.s.len() && self.s[self.pos].is_ascii_whitespace() {
        self.pos += 1;
      }
    }

    fn parse_add_sub(&mut self) -> Option<(f64, bool)> {
      let mut lhs = self.parse_mul_div()?;
      loop {
        self.skip_ws();
        if self.pos >= self.s.len() {
          break;
        }
        let op = self.s[self.pos];
        if op == b'+' || op == b'-' {
          self.pos += 1;
          let rhs = self.parse_mul_div()?;
          lhs = if op == b'+' {
            (lhs.0 + rhs.0, lhs.1 || rhs.1)
          } else {
            (lhs.0 - rhs.0, lhs.1 || rhs.1)
          };
        } else {
          break;
        }
      }
      Some(lhs)
    }

    fn parse_mul_div(&mut self) -> Option<(f64, bool)> {
      let mut lhs = self.parse_unary()?;
      loop {
        self.skip_ws();
        if self.pos >= self.s.len() {
          break;
        }
        let op = self.s[self.pos];
        if op == b'*' || op == b'/' {
          self.pos += 1;
          let rhs = self.parse_unary()?;
          if op == b'*' {
            lhs = (lhs.0 * rhs.0, lhs.1 || rhs.1);
          } else {
            if rhs.0.abs() <= 1e-9 {
              return None;
            }
            lhs = (lhs.0 / rhs.0, lhs.1 && !rhs.1);
          }
        } else {
          break;
        }
      }
      Some(lhs)
    }

    fn parse_unary(&mut self) -> Option<(f64, bool)> {
      self.skip_ws();
      if self.pos < self.s.len() && self.s[self.pos] == b'-' {
        self.pos += 1;
        let (v, is_len) = self.parse_unary()?;
        return Some((-v, is_len));
      }
      if self.pos < self.s.len() && self.s[self.pos] == b'+' {
        self.pos += 1;
        return self.parse_unary();
      }
      self.parse_primary()
    }

    fn parse_primary(&mut self) -> Option<(f64, bool)> {
      self.skip_ws();
      if self.pos >= self.s.len() {
        return None;
      }
      if self.s[self.pos..].starts_with(b"calc(") {
        self.pos += 5;
        let v = self.parse_add_sub()?;
        self.skip_ws();
        if self.pos < self.s.len() && self.s[self.pos] == b')' {
          self.pos += 1;
          return Some(v);
        }
        return None;
      }
      if self.s[self.pos] == b'(' {
        self.pos += 1;
        let v = self.parse_add_sub()?;
        self.skip_ws();
        if self.pos < self.s.len() && self.s[self.pos] == b')' {
          self.pos += 1;
          return Some(v);
        }
        return None;
      }
      let start = self.pos;
      while self.pos < self.s.len() {
        let b = self.s[self.pos];
        if b.is_ascii_alphanumeric() || b == b'.' || b == b'%' {
          self.pos += 1;
        } else {
          break;
        }
      }
      if self.pos == start {
        return None;
      }
      let tok = std::str::from_utf8(&self.s[start..self.pos]).ok()?;
      parse_unit_atom(tok, self.font_px, self.root_font, self.vw, self.vh, self.allow_pct_as_font)
    }
  }

  fn parse_border_width_token(tok: &str, font_px: f64, root_font: f64, vw: f64, vh: f64) -> Option<f32> {
    match tok {
      "thin" => Some(1.0),
      "medium" => Some(3.0),
      "thick" => Some(5.0),
      "none" | "hidden" => Some(0.0),
      _ => parse_box_length_px(tok, font_px, root_font, vw, vh).map(|v| v.max(0.0) as f32),
    }
  }

  fn parse_border_line(lower: &str, font_px: f64, root_font: f64, vw: f64, vh: f64) -> (f32, bool) {
    let trimmed = lower.trim();
    if trimmed.is_empty() || trimmed == "none" || trimmed == "0" || trimmed == "0px" || trimmed == "hidden" {
      return (0.0, false);
    }
    let mut width: Option<f32> = None;
    let mut has_style = false;
    let mut style_none = false;
    let mut transparent = false;
    for tok in split_css_values(trimmed) {
      if matches!(tok, "none" | "hidden") {
        style_none = true;
      } else if matches!(tok, "solid" | "dashed" | "dotted" | "double" | "groove" | "ridge" | "inset" | "outset") {
        has_style = true;
      } else if tok == "transparent" {
        transparent = true;
      } else if let Some(w) = parse_border_width_token(tok, font_px, root_font, vw, vh) {
        width = Some(w);
      } else if let Some(c) = parse_color(tok)
        && c.a <= 0.001 {
          transparent = true;
        }
    }
    if style_none {
      return (0.0, false);
    }
    let w = width.unwrap_or(if has_style { 1.0 } else { 0.0 });
    (w, w > 0.0 && !transparent)
  }
}

#[cfg(all(test, feature = "css"))]
#[test]
fn grouped_selectors_keep_matching_branches_and_synthetic_root_classes() {
  let doc = Document::parse(
    r#"<html><body><main id="docs"><p class="lead">Intro</p></main></body></html>"#,
  );
  let css = r#"
    .missing *, #absent *, .dark #docs :is(.missing, .lead):not(.excluded) { font-size: 24px }
    .missing .lead, #absent .lead { font-size: 8px }
  "#;
  let opts = CssOptions {
    enabled: true,
    viewport_width_px: 412.0,
    viewport_height_px: 823.0,
    synthetic_root_class: Some("dark"),
    dark_mode_emulated: true,
    has_theme_toggle_script: false,
    html_compression_ratio: 1.0,
  };
  let styles = compute_styles(&doc, &[("theme.css", css, css.len())], &opts);
  let paragraph = doc.elements_by_tag("p").next().unwrap();
  assert_eq!(styles.styles[paragraph].font_size_px, 24.0);
}

#[cfg(all(test, feature = "css"))]
#[test]
fn class_rules_keep_cascade_order_and_pseudo_content() {
  let doc = Document::parse(
    r#"<html><body><p class="icon final lead">Text</p><i style="font-size: 17px"></i></body></html>"#,
  );
  let opts = CssOptions {
    enabled: true,
    viewport_width_px: 412.0,
    viewport_height_px: 823.0,
    synthetic_root_class: None,
    dark_mode_emulated: false,
    has_theme_toggle_script: false,
    html_compression_ratio: 1.0,
  };
  let css = r#"
    :root { --size: 23px }
    .lead { font-size: 15px }
    .final { font-size: var(--size) }
    body .lead { font-weight: 700 }
    .icon::before { content: "!" }
  "#;
  let styles = compute_styles(&doc, &[("theme.css", css, css.len())], &opts);
  let paragraph = &styles.styles[doc.elements_by_tag("p").next().unwrap()];
  assert_eq!(paragraph.font_size_px, 23.0);
  assert_eq!(paragraph.font_weight, 700);
  assert!(paragraph.has_pseudo_content);

  let inline = compute_styles(&doc, &[], &opts);
  assert_eq!(inline.styles[doc.elements_by_tag("i").next().unwrap()].font_size_px, 17.0);
}
