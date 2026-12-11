//! Zero-Chrome 2D CSS Layout Emulator powered by `taffy` (optional `layout` feature).
//! Computes approximate bounding rects `(x, y, width, height)` in ~2-4ms inside Workers:
//! - True above-the-fold (`412x823` mobile / `1350x940` desktop) LCP hero candidate area
//! - 2-pass Image-Shift CLS simulation (`0x0` unsized imgs -> sniffed natural dimensions)
//! - Rendered `(width, height)` for `image-aspect-ratio` & `image-size-responsive`
//! - 2D target boxes + 24px neighbor circle spacing for `target-size` (WCAG 2.2 AA 2.5.8)

use std::collections::HashMap;

use crate::css::{DisplayMode, JustifyContentMode, StyleEngine};
use crate::html::{Document, NodeId};
use crate::image_sniff::ImageMeta;

#[derive(Debug, Clone, Copy, Default)]
pub struct Rect {
  pub x: f32,
  pub y: f32,
  pub width: f32,
  pub height: f32,
}

impl Rect {
  pub fn area(&self) -> f32 {
    self.width.max(0.0) * self.height.max(0.0)
  }

  pub fn visible_area_in(&self, vw: f32, vh: f32) -> f32 {
    let x0 = self.x.max(0.0).min(vw);
    let y0 = self.y.max(0.0).min(vh);
    let x1 = (self.x + self.width).max(0.0).min(vw);
    let y1 = (self.y + self.height).max(0.0).min(vh);
    (x1 - x0).max(0.0) * (y1 - y0).max(0.0)
  }

  pub fn center(&self) -> (f32, f32) {
    (self.x + self.width * 0.5, self.y + self.height * 0.5)
  }
}

#[derive(Debug, Clone)]
pub struct LayoutShiftItem {
  pub node_id: NodeId,
  pub delta_y: f32,
  pub score: f64,
}

#[derive(Debug, Clone, Default)]
pub struct LayoutEngine {
  pub enabled: bool,
  pub viewport_w: f32,
  pub viewport_h: f32,
  pub rects: HashMap<NodeId, Rect>,
  /// 2-pass image-induced CLS floor (Blink `impact_fraction * distance_fraction`).
  pub ssr_image_cls: f64,
  pub shifted_nodes: Vec<LayoutShiftItem>,
  /// Largest visible element inside viewport (`(node_id, visible_area, is_img)`).
  pub lcp_hero_node: Option<(NodeId, f32, bool)>,
  /// True if any body subtree overflows viewport width horizontally.
  pub has_horizontal_overflow: bool,
}

#[cfg(not(feature = "layout"))]
pub fn compute_layout(
  _doc: &Document,
  _styles: &StyleEngine,
  _img_metas: &HashMap<NodeId, ImageMeta>,
  viewport_w: f32,
  viewport_h: f32,
  _enabled: bool,
) -> LayoutEngine {
  LayoutEngine {
    viewport_w,
    viewport_h,
    ..Default::default()
  }
}

#[cfg(feature = "layout")]
pub fn compute_layout(
  doc: &Document,
  styles: &StyleEngine,
  img_metas: &HashMap<NodeId, ImageMeta>,
  viewport_w: f32,
  viewport_h: f32,
  enabled: bool,
) -> LayoutEngine {
  if !enabled {
    return LayoutEngine {
      viewport_w,
      viewport_h,
      ..Default::default()
    };
  }
  let Some(body_id) = doc.body_node else {
    return LayoutEngine {
      viewport_w,
      viewport_h,
      ..Default::default()
    };
  };

  // Pass 1: Before unsized images load (unsized imgs without width/height/aspect-ratio are 0x0)
  let pass1 = run_taffy_pass(doc, styles, img_metas, body_id, viewport_w, false);

  // Check if any in-flow image with sniffed dimensions lacks both definite px axes (needs Pass 2)
  let has_unsized_with_meta = img_metas.keys().any(|&nid| {
    let st = styles.styles.get(nid);
    if st.is_some_and(|s| s.is_out_of_flow) {
      return false;
    }
    doc.element(nid).is_some_and(|el| {
      let has_html_w = el.attr("width").is_some_and(|w| !w.trim().is_empty() && !w.trim().ends_with('%'));
      let has_html_h = el.attr("height").is_some_and(|h| !h.trim().is_empty() && !h.trim().ends_with('%'));
      let has_css_both = st.is_some_and(|s| s.explicit_width_px.is_some() && s.explicit_height_px.is_some());
      let has_css_override = st.is_some_and(|s| s.width_auto || s.height_auto || s.width_pct.is_some() || s.height_pct.is_some());
      !has_css_both && (!(has_html_w && has_html_h) || has_css_override)
    })
  });

  let (final_rects, ssr_image_cls, shifted_nodes) = if has_unsized_with_meta {
    // Pass 2: After images decode (plug in sniffed natural dimensions scaled to container)
    let pass2 = run_taffy_pass(doc, styles, img_metas, body_id, viewport_w, true);
    let (cls, shifts) = compute_cls_between(&pass1, &pass2, viewport_w, viewport_h);
    (pass2, cls, shifts)
  } else {
    (pass1, 0.0, Vec::new())
  };

  // Pick true above-the-fold LCP hero candidate by largest visible area in viewport
  let mut best_hero: Option<(NodeId, f32, bool)> = None;
  let mut has_overflow = false;
  for (&nid, rect) in &final_rects {
    if rect.x + rect.width > viewport_w + 16.0 && rect.width > viewport_w {
      has_overflow = true;
    }
    let vis_area = rect.visible_area_in(viewport_w, viewport_h);
    if vis_area < 2000.0 {
      continue;
    }
    let Some(el) = doc.element(nid) else { continue };
    let is_img = el.tag == "img"
      && (el.attr("src").is_some_and(|s| !s.is_empty() && !s.starts_with("data:"))
        || el.attr("srcset").is_some_and(|s| !s.trim().is_empty()));
    let is_text_hero = matches!(el.tag.as_str(), "h1" | "h2" | "h3" | "p" | "blockquote" | "figcaption" | "li")
      && !doc.visible_text(nid).is_empty();
    if (is_img || is_text_hero)
      && best_hero.is_none_or(|(_, best_area, _)| vis_area > best_area) {
        best_hero = Some((nid, vis_area, is_img));
      }
  }

  LayoutEngine {
    enabled: true,
    viewport_w,
    viewport_h,
    rects: final_rects,
    ssr_image_cls,
    shifted_nodes,
    lcp_hero_node: best_hero,
    has_horizontal_overflow: has_overflow,
  }
}

#[cfg(feature = "layout")]
fn run_taffy_pass(
  doc: &Document,
  styles: &StyleEngine,
  img_metas: &HashMap<NodeId, ImageMeta>,
  body_id: NodeId,
  viewport_w: f32,
  images_loaded: bool,
) -> HashMap<NodeId, Rect> {
  use taffy::style_helpers::{auto, length, percent};
  use taffy::{AvailableSpace, Dimension, Display, FlexDirection, FlexWrap, JustifyContent, Size, Style, TaffyTree};

  let mut tree: TaffyTree<NodeId> = TaffyTree::with_capacity(doc.element_count.min(2000));
  let mut map: Vec<(taffy::NodeId, NodeId)> = Vec::with_capacity(doc.element_count.min(2000));
  let mut count = 0usize;

  fn build_node(
    doc: &Document,
    styles: &StyleEngine,
    img_metas: &HashMap<NodeId, ImageMeta>,
    dom_id: NodeId,
    viewport_w: f32,
    images_loaded: bool,
    tree: &mut TaffyTree<NodeId>,
    map: &mut Vec<(taffy::NodeId, NodeId)>,
    count: &mut usize,
  ) -> Option<taffy::NodeId> {
    if *count >= 1800 {
      return None;
    }
    let el = doc.element(dom_id)?;
    // Preserve `aria-hidden="true"` visual icons/SVGs inside buttons & links in Taffy!
    if doc.is_visually_dom_hidden(dom_id) || styles.is_visually_hidden(dom_id) {
      return None;
    }
    if matches!(el.tag.as_str(), "script" | "style" | "template" | "noscript" | "head") {
      return None;
    }
    *count += 1;

    let st = styles.styles.get(dom_id);
    let mut tstyle = Style::default();

    let disp = st.map(|s| s.display).unwrap_or(DisplayMode::Block);
    let is_horiz_grid = disp == DisplayMode::Grid && st.is_some_and(|s| s.grid_horizontal);
    tstyle.display = match disp {
      DisplayMode::Flex => Display::Flex,
      DisplayMode::Grid if is_horiz_grid => Display::Flex,
      DisplayMode::Grid | DisplayMode::Block | DisplayMode::Inline | DisplayMode::InlineBlock => Display::Block,
      DisplayMode::None => Display::None,
    };
    if disp == DisplayMode::Flex || is_horiz_grid {
      let is_col = disp == DisplayMode::Flex && st.is_some_and(|s| s.flex_column);
      tstyle.flex_direction = if is_col { FlexDirection::Column } else { FlexDirection::Row };
      // CSS default is `flex-wrap: nowrap`; only wrap when stylesheet sets `flex-wrap: wrap`
      // (or for multi-column grids emulated as horizontal flex)!
      tstyle.flex_wrap = if !is_col && (is_horiz_grid || st.is_some_and(|s| s.flex_wrap)) {
        FlexWrap::Wrap
      } else {
        FlexWrap::NoWrap
      };
    }
    if let Some(s) = st {
      if s.is_out_of_flow {
        tstyle.position = taffy::Position::Absolute;
        if s.has_inset_zero {
          tstyle.inset = taffy::Rect {
            left: length(0.0_f32),
            right: length(0.0_f32),
            top: length(0.0_f32),
            bottom: length(0.0_f32),
          };
        }
      }
      if let Some(jc) = s.justify_content {
        tstyle.justify_content = Some(match jc {
          JustifyContentMode::Start => JustifyContent::FlexStart,
          JustifyContentMode::End => JustifyContent::FlexEnd,
          JustifyContentMode::Center => JustifyContent::Center,
          JustifyContentMode::SpaceBetween => JustifyContent::SpaceBetween,
          JustifyContentMode::SpaceAround => JustifyContent::SpaceAround,
          JustifyContentMode::SpaceEvenly => JustifyContent::SpaceEvenly,
        });
      }
      if s.flex_grow > 0.0 {
        tstyle.flex_grow = s.flex_grow;
      }
      if let Some(sh) = s.flex_shrink {
        tstyle.flex_shrink = sh;
      }
      if let Some(ar) = s.aspect_ratio {
        tstyle.aspect_ratio = Some(ar as f32);
      }
      if s.col_gap_px > 0.0 || s.row_gap_px > 0.0 || s.gap_px > 0.0 {
        let cw = if s.col_gap_px > 0.0 { s.col_gap_px } else { s.gap_px };
        let rh = if s.row_gap_px > 0.0 { s.row_gap_px } else { s.gap_px };
        tstyle.gap = Size {
          width: length(cw as f32),
          height: length(rh as f32),
        };
      }
      if s.padding_left > 0.0 || s.padding_right > 0.0 || s.padding_top > 0.0 || s.padding_bottom > 0.0 {
        tstyle.padding = taffy::Rect {
          left: length(s.padding_left as f32),
          right: length(s.padding_right as f32),
          top: length(s.padding_top as f32),
          bottom: length(s.padding_bottom as f32),
        };
      }
      if s.border_left_px > 0.0 || s.border_right_px > 0.0 || s.border_top_px > 0.0 || s.border_bottom_px > 0.0 {
        tstyle.border = taffy::Rect {
          left: length(s.border_left_px),
          right: length(s.border_right_px),
          top: length(s.border_top_px),
          bottom: length(s.border_bottom_px),
        };
      }
      if s.margin_left != 0.0
        || s.margin_right != 0.0
        || s.margin_top != 0.0
        || s.margin_bottom != 0.0
        || s.margin_left_auto
        || s.margin_right_auto
      {
        tstyle.margin = taffy::Rect {
          left: if s.margin_left_auto { auto() } else { length(s.margin_left.max(0.0)) },
          right: if s.margin_right_auto { auto() } else { length(s.margin_right.max(0.0)) },
          top: length(s.margin_top.max(0.0)),
          bottom: length(s.margin_bottom.max(0.0)),
        };
      }
      if let Some(w) = s.explicit_width_px {
        tstyle.size.width = length(w as f32);
      } else if let Some(wp) = s.width_pct {
        tstyle.size.width = percent(wp);
      }
      if let Some(h) = s.explicit_height_px {
        tstyle.size.height = length(h as f32);
      } else if let Some(hp) = s.height_pct {
        tstyle.size.height = percent(hp);
      }
      if let Some(mw) = s.min_width_px {
        tstyle.min_size.width = length(mw as f32);
      }
      if let Some(mh) = s.min_height_px {
        tstyle.min_size.height = length(mh as f32);
      }
      if let Some(xw) = s.max_width_px {
        tstyle.max_size.width = length(xw as f32);
      } else if let Some(p) = s.max_width_pct {
        tstyle.max_size.width = percent(p);
      }
      if let Some(xh) = s.max_height_px {
        tstyle.max_size.height = length(xh as f32);
      } else if let Some(p) = s.max_height_pct {
        tstyle.max_size.height = percent(p);
      }
    }

    // Replaced-element image sizing (handles Pass 1 unsized = 0x0, Pass 2 sniffed natural dimensions,
    // single-axis HTML/CSS constraints, `width/height: auto`, `max-width`/`max-height`, and `aspect-ratio`)
    if el.tag == "img" {
      let parse_html_px = |raw: Option<&str>| -> Option<f32> {
        let t = raw?.trim();
        if t.ends_with('%') {
          return None;
        }
        t.trim_end_matches("px").trim().parse::<f32>().ok().filter(|&v| v > 0.0)
      };
      let attr_w = parse_html_px(el.attr("width"));
      let attr_h = parse_html_px(el.attr("height"));
      let css_w_auto = st.is_some_and(|s| s.width_auto);
      let css_h_auto = st.is_some_and(|s| s.height_auto);
      let max_w_px = st.and_then(|s| s.max_width_px.map(|v| v as f32));
      let max_h_px = st.and_then(|s| s.max_height_px.map(|v| v as f32));
      let css_w_px = st.and_then(|s| s.explicit_width_px.map(|v| v as f32));
      let css_h_px = st.and_then(|s| s.explicit_height_px.map(|v| v as f32));
      let css_w_pct = st.and_then(|s| s.width_pct);
      let css_h_pct = st.and_then(|s| s.height_pct);

      let meta = if images_loaded { img_metas.get(&dom_id).copied() } else { None };
      let nat_ratio = meta
        .filter(|m| m.width > 0 && m.height > 0)
        .map(|m| m.width as f32 / m.height as f32)
        .or_else(|| match (attr_w, attr_h) {
          (Some(w), Some(h)) if h > 0.0 => Some(w / h),
          _ => None,
        });
      let eff_ratio = st.and_then(|s| s.aspect_ratio.map(|r| r as f32)).or(nat_ratio);

      let def_w = css_w_px.or_else(|| if css_w_pct.is_none() && !css_w_auto { attr_w } else { None });
      let def_h = css_h_px.or_else(|| if css_h_pct.is_none() && !css_h_auto { attr_h } else { None });

      match (def_w, def_h) {
        (Some(mut w), Some(mut h)) => {
          if css_w_px.is_none() && w > viewport_w {
            let sc = viewport_w / w;
            w = viewport_w;
            if css_h_px.is_none() {
              h *= sc;
            }
          }
          if let Some(mw) = max_w_px
            && w > mw {
              w = mw;
            }
          if let Some(mh) = max_h_px
            && h > mh {
              h = mh;
            }
          tstyle.size.width = length(w);
          tstyle.size.height = length(h);
          tstyle.aspect_ratio = None;
        }
        (Some(mut w), None) => {
          if css_w_px.is_none() && w > viewport_w {
            w = viewport_w;
          }
          if let Some(mw) = max_w_px
            && w > mw {
              w = mw;
            }
          if let Some(r) = eff_ratio {
            let mut h = w / r;
            if let Some(mh) = max_h_px
              && h > mh && h > 0.0 {
                let sc = mh / h;
                h = mh;
                w *= sc;
              }
            tstyle.size.width = length(w);
            if css_h_pct.is_none() {
              tstyle.size.height = length(h);
            }
          } else {
            tstyle.size.width = length(w);
            if !images_loaded && tstyle.size.height == Dimension::Auto {
              tstyle.size.height = length(0.0_f32);
            }
          }
        }
        (None, Some(mut h)) => {
          if let Some(mh) = max_h_px
            && h > mh {
              h = mh;
            }
          if let Some(r) = eff_ratio {
            let mut w = h * r;
            if let Some(mw) = max_w_px
              && w > mw && w > 0.0 {
                let sc = mw / w;
                w = mw;
                h *= sc;
              }
            if w > viewport_w && css_w_pct.is_none() {
              let sc = viewport_w / w;
              w = viewport_w;
              h *= sc;
            }
            if css_w_pct.is_none() {
              tstyle.size.width = length(w);
            }
            tstyle.size.height = length(h);
          } else {
            // SVG or unsniffed logo with explicit CSS height (e.g. `<img class="h-4" src="logo.svg">`)
            tstyle.size.height = length(h);
            if css_w_pct.is_none() && tstyle.size.width == Dimension::Auto && h > 0.0 {
              tstyle.size.width = length((h * 2.0).min(viewport_w));
            }
          }
        }
        (None, None) => {
          if css_w_pct.is_some() || css_h_pct.is_some() {
            if let Some(r) = eff_ratio {
              tstyle.aspect_ratio = Some(r);
            } else if !images_loaded && tstyle.size.height == Dimension::Auto {
              tstyle.size.height = length(0.0_f32);
            }
          } else if let Some(m) = meta.filter(|m| m.width > 0 && m.height > 0) {
            let mut w = m.width as f32;
            let mut h = m.height as f32;
            if let Some(mw) = max_w_px
              && w > mw && w > 0.0 {
                let sc = mw / w;
                w *= sc;
                h *= sc;
              }
            if let Some(mh) = max_h_px
              && h > mh && h > 0.0 {
                let sc = mh / h;
                w *= sc;
                h *= sc;
              }
            if w > viewport_w && w > 0.0 {
              let sc = viewport_w / w;
              w *= sc;
              h *= sc;
            }
            tstyle.size.width = length(w);
            tstyle.size.height = length(h);
          } else if !images_loaded && tstyle.size.height == Dimension::Auto {
            tstyle.size.height = length(0.0_f32);
          } else if images_loaded {
            // Unsniffed image (e.g. `.svg` logo inside `<a>`) without explicit width/height:
            // avoid collapsing an interactive icon/logo to 0x0!
            let is_svg_src = el
              .attr("src")
              .is_some_and(|s| s.to_ascii_lowercase().contains(".svg"));
            let in_interactive = doc.nodes[dom_id]
              .parent
              .and_then(|p| doc.element(p))
              .is_some_and(|p| matches!(p.tag.as_str(), "a" | "button"));
            if is_svg_src || in_interactive {
              if tstyle.size.width == Dimension::Auto {
                tstyle.size.width = length(48.0_f32.min(viewport_w));
              }
              if tstyle.size.height == Dimension::Auto {
                tstyle.size.height = length(24.0_f32);
              }
            }
          }
        }
      }
    }

    // SVG intrinsic sizing (prevents <a><svg/></a> icons/logos from collapsing to 0x0!)
    if el.tag == "svg" {
      let mut sw = el.attr("width").and_then(|s| s.trim().trim_end_matches("px").parse::<f32>().ok());
      let mut sh = el.attr("height").and_then(|s| s.trim().trim_end_matches("px").parse::<f32>().ok());
      if (sw.is_none() || sh.is_none())
        && let Some(vb) = el.attr("viewbox").or_else(|| el.attr("viewBox")) {
          let nums: Vec<f32> = vb
            .split(|c: char| c.is_ascii_whitespace() || c == ',')
            .filter_map(|p| p.parse::<f32>().ok())
            .collect();
          if nums.len() == 4 && nums[2] > 0.0 && nums[3] > 0.0 {
            if let (None, Some(eh)) = (sw, st.and_then(|s| s.explicit_height_px.map(|v| v as f32)).or(sh)) {
              sw = Some((eh * nums[2] / nums[3]).min(viewport_w));
              sh = Some(eh);
            } else if let (Some(ew), None) = (st.and_then(|s| s.explicit_width_px.map(|v| v as f32)).or(sw), sh) {
              sh = Some(ew * nums[3] / nums[2]);
              sw = Some(ew);
            } else {
              sw = sw.or(Some(nums[2].min(viewport_w)));
              sh = sh.or(Some(nums[3].min(viewport_w)));
            }
          }
        }
      let w_val = sw.unwrap_or(24.0).min(viewport_w);
      let h_val = sh.unwrap_or(24.0).min(viewport_w);
      if tstyle.size.width == Dimension::Auto {
        tstyle.size.width = length(w_val);
      }
      if tstyle.size.height == Dimension::Auto {
        tstyle.size.height = length(h_val);
      }
    }

    let mut children = Vec::new();
    let mut all_children_inline = true;
    let mut el_child_count = 0usize;
    let fs = st.map(|s| s.font_size_px as f32).unwrap_or(16.0);
    let lh = st
      .and_then(|s| s.line_height_px.map(|v| v as f32))
      .unwrap_or(fs * 1.35);

    if !matches!(el.tag.as_str(), "select" | "textarea") {
      for c in doc.children(dom_id) {
        if let Some(tn) = build_node(doc, styles, img_metas, c, viewport_w, images_loaded, tree, map, count) {
          el_child_count += 1;
          let is_inline = styles.styles.get(c).is_some_and(|s| s.is_inline_level)
            || doc.element(c).is_some_and(|ce| matches!(ce.tag.as_str(), "br" | "wbr"));
          if !is_inline {
            all_children_inline = false;
          }
          children.push(tn);
        }
      }
    }

    // For block containers holding only inline/inline-block children (e.g. <p>/<div> link rows),
    // flow horizontally so sibling inline links don't stack 0px apart vertically!
    if disp == DisplayMode::Block && el_child_count >= 2 && all_children_inline {
      tstyle.display = Display::Flex;
      tstyle.flex_direction = FlexDirection::Row;
      tstyle.flex_wrap = FlexWrap::Wrap;
    }

    // Preserve CSS `line-height` minimum line-box height on non-leaf `<li>`/`<p>`/`<dt>`/`<dd>`/`<a>`/`<button>`
    // so e.g. `<li style="line-height: 2"><a href="..."><img height="20"></a></li>` keeps its 32px row height!
    if !children.is_empty()
      && tstyle.min_size.height == Dimension::Auto
      && (el.tag == "li" || (matches!(el.tag.as_str(), "p" | "dt" | "dd" | "a" | "button") && all_children_inline))
      && let Some(s) = st
        && let Some(css_lh) = s.line_height_px {
          let pad_border_y = (s.padding_y_px as f32) + s.border_top_px + s.border_bottom_px;
          tstyle.min_size.height = length(css_lh as f32 + pad_border_y);
        }

    // If an element has BOTH element children (e.g. <svg/> icon) AND direct text (`<button><svg/>Label</button>`),
    // add a synthetic text leaf so the button/link includes both icon AND label dimensions!
    if !children.is_empty() && el.tag != "img" && el.tag != "svg" {
      let mut direct_chars = 0usize;
      for c in doc.children(dom_id) {
        if let Some(t) = doc.nodes[c].as_text() {
          direct_chars += t.trim().chars().count();
        }
      }
      if direct_chars > 0 {
        let est_w = (direct_chars as f32 * fs * 0.55).min(viewport_w);
        let lines = ((direct_chars as f32 * fs * 0.55) / viewport_w.max(60.0)).ceil().max(1.0);
        let mut txt_style = Style::default();
        txt_style.size.width = length(est_w);
        txt_style.size.height = length(lines * lh);
        if let Ok(txt_tn) = tree.new_leaf(txt_style) {
          children.push(txt_tn);
        }
      }
    }

    // Leaf text/control/icon intrinsic size estimate (proportional avg char width ~0.55 * font_size)
    if children.is_empty() && el.tag != "img" && el.tag != "svg" {
      if el.tag == "select" {
        let mut max_chars = 8usize;
        for opt_id in doc.descendants(dom_id) {
          if doc.element(opt_id).is_some_and(|e| e.tag == "option") {
            let n = doc.visible_text(opt_id).chars().count();
            if n > max_chars {
              max_chars = n;
            }
          }
        }
        let pad_x = st.map(|s| s.padding_x_px as f32).unwrap_or(0.0);
        let pad_y = st.map(|s| s.padding_y_px as f32).unwrap_or(0.0);
        if tstyle.size.width == Dimension::Auto {
          tstyle.size.width = length((max_chars as f32 * fs * 0.55 + 28.0 + pad_x).clamp(80.0, viewport_w));
        }
        if tstyle.size.height == Dimension::Auto {
          tstyle.size.height = length((lh + pad_y).max(28.0));
        }
      } else if el.tag == "textarea" {
        if tstyle.size.width == Dimension::Auto {
          tstyle.size.width = length(200.0_f32.min(viewport_w));
        }
        if tstyle.size.height == Dimension::Auto {
          tstyle.size.height = length((lh * 2.0 + 12.0).max(48.0));
        }
      } else {
        let txt = doc.visible_text(dom_id);
        let char_count = txt.chars().count();
        if char_count > 0 {
          let est_w = (char_count as f32 * fs * 0.55).min(viewport_w);
          let lines = ((char_count as f32 * fs * 0.55) / viewport_w.max(60.0)).ceil().max(1.0);
          if tstyle.size.width == Dimension::Auto
            && (matches!(disp, DisplayMode::Inline | DisplayMode::InlineBlock | DisplayMode::Flex)
              || st.is_some_and(|s| s.is_inline_level)
              || matches!(el.tag.as_str(), "a" | "button"))
          {
            tstyle.size.width = length(est_w + st.map(|s| s.padding_x_px as f32).unwrap_or(0.0));
          }
          if tstyle.size.height == Dimension::Auto {
            tstyle.size.height = length(lines * lh + st.map(|s| s.padding_y_px as f32).unwrap_or(0.0));
          }
        } else if el.tag == "input" {
          if tstyle.size.width == Dimension::Auto {
            tstyle.size.width = length(160.0_f32);
          }
          if tstyle.size.height == Dimension::Auto {
            tstyle.size.height = length(32.0_f32);
          }
        } else if st.is_some_and(|s| {
          s.has_pseudo_content
            || (matches!(el.tag.as_str(), "span" | "i" | "a" | "button") && s.has_bg_image)
        }) {
          // Icon font (`::before` content) or background-image icon/logo `<span>`/`<i>`/`<a>`/`<button>`
          let min_dim = if matches!(el.tag.as_str(), "a" | "button") && st.is_some_and(|s| s.has_bg_image) {
            fs.max(24.0)
          } else {
            fs
          };
          if tstyle.size.width == Dimension::Auto {
            tstyle.size.width = length(min_dim + st.map(|s| s.padding_x_px as f32).unwrap_or(0.0));
          }
          if tstyle.size.height == Dimension::Auto {
            tstyle.size.height = length(min_dim + st.map(|s| s.padding_y_px as f32).unwrap_or(0.0));
          }
        }
      }
    }

    let tn = if children.is_empty() {
      tree.new_leaf_with_context(tstyle, dom_id).ok()?
    } else {
      let n = tree.new_with_children(tstyle, &children).ok()?;
      let _ = tree.set_node_context(n, Some(dom_id));
      n
    };
    map.push((tn, dom_id));
    Some(tn)
  }

  let Some(root_tn) = build_node(
    doc,
    styles,
    img_metas,
    body_id,
    viewport_w,
    images_loaded,
    &mut tree,
    &mut map,
    &mut count,
  ) else {
    return HashMap::new();
  };

  let _ = tree.compute_layout(
    root_tn,
    Size {
      width: AvailableSpace::Definite(viewport_w),
      height: AvailableSpace::MaxContent,
    },
  );

  // Walk tree accumulating absolute (x, y) coordinates
  let mut rects = HashMap::with_capacity(map.len());
  fn collect_abs(
    tree: &TaffyTree<NodeId>,
    tn: taffy::NodeId,
    ox: f32,
    oy: f32,
    rects: &mut HashMap<NodeId, Rect>,
  ) {
    let Ok(l) = tree.layout(tn) else { return };
    let x = ox + l.location.x;
    let y = oy + l.location.y;
    if let Some(&dom_id) = tree.get_node_context(tn) {
      rects.insert(
        dom_id,
        Rect {
          x,
          y,
          width: l.size.width,
          height: l.size.height,
        },
      );
    }
    if let Ok(children) = tree.children(tn) {
      for c in children {
        collect_abs(tree, c, x, y, rects);
      }
    }
  }
  collect_abs(&tree, root_tn, 0.0, 0.0, &mut rects);
  rects
}

#[cfg(feature = "layout")]
fn compute_cls_between(
  before: &HashMap<NodeId, Rect>,
  after: &HashMap<NodeId, Rect>,
  vw: f32,
  vh: f32,
) -> (f64, Vec<LayoutShiftItem>) {
  let vp_area = (vw * vh).max(1.0);
  let max_dim = vw.max(vh).max(1.0);
  let mut total_impact_area = 0.0f32;
  let mut max_distance = 0.0f32;
  let mut items = Vec::new();

  for (&nid, r1) in before {
    let Some(r2) = after.get(&nid) else { continue };
    let dy = (r2.y - r1.y).abs();
    if dy < 3.0 || r1.y > vh {
      continue;
    }
    let vis1 = r1.visible_area_in(vw, vh);
    let vis2 = r2.visible_area_in(vw, vh);
    let union_area = vis1.max(vis2);
    if union_area < 200.0 {
      continue;
    }
    total_impact_area += union_area;
    if dy > max_distance {
      max_distance = dy;
    }
    let node_score = ((union_area / vp_area).min(1.0) * (dy / max_dim).min(1.0)) as f64;
    items.push(LayoutShiftItem {
      node_id: nid,
      delta_y: dy,
      score: (node_score * 1000.0).round() / 1000.0,
    });
  }

  let impact_fraction = (total_impact_area / vp_area).min(1.0) as f64;
  let distance_fraction = (max_distance / max_dim).min(1.0) as f64;
  let cls = ((impact_fraction * distance_fraction) * 1000.0).round() / 1000.0;
  items.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
  items.truncate(10);
  (cls, items)
}

fn target_destination(doc: &Document, id: NodeId) -> Option<&str> {
  let el = doc.element(id)?;
  if !matches!(el.tag.as_str(), "a" | "area") {
    return None;
  }
  let href = el.attr("href")?.trim();
  if href.is_empty()
    || href == "#"
    || href.ends_with('#')
    || href.to_ascii_lowercase().starts_with("javascript:")
  {
    return None;
  }
  Some(href)
}

fn target_pair_collides(
  doc: &Document,
  styles: &StyleEngine,
  nid: NodeId,
  cx: f32,
  cy: f32,
  nid_oof: bool,
  nid_parent: Option<NodeId>,
  other_id: NodeId,
  other: Rect,
) -> bool {
  // Check Euclidean distance FIRST before walking ancestors or checking destination/styles.
  let closest_x = cx.clamp(other.x, other.x + other.width);
  let closest_y = cy.clamp(other.y, other.y + other.height);
  let dx = cx - closest_x;
  let dy = cy - closest_y;
  let fails_box = dx * dx + dy * dy < 11.95 * 11.95;
  let fails_center = !fails_box
    && (other.width + 0.05 < 24.0 || other.height + 0.05 < 24.0)
    && {
      let (ox, oy) = other.center();
      let cdx = cx - ox;
      let cdy = cy - oy;
      cdx * cdx + cdy * cdy < 23.95 * 23.95
    };
  if !fails_box && !fails_center {
    return false;
  }
  // Skip ancestor/descendant pairs
  if doc.ancestors(nid).any(|a| a == other_id) || doc.ancestors(other_id).any(|a| a == nid) {
    return false;
  }
  // Exact axe-core `_hasSameDestination`: two links to the same URL are not separate targets
  if let (Some(da), Some(db)) = (target_destination(doc, nid), target_destination(doc, other_id))
    && da == db {
      return false;
    }
  // Skip bogus (0,0) collisions between unpositioned `position: absolute|fixed` widgets with different parents
  let other_oof = styles.styles.get(other_id).is_some_and(|s| s.is_out_of_flow);
  if (nid_oof || other_oof) && nid_parent != doc.nodes[other_id].parent {
    return false;
  }
  true
}

/// Exact WCAG 2.2 AA 2.5.8 24px spacing circle check over 2D target rects (with axe-core 0.05 rounding margin,
/// ancestor/descendant filter, `_hasSameDestination` exemption, and out-of-flow `(0,0)` pileup guard).
pub fn fails_24px_target_spacing(
  doc: &Document,
  styles: &StyleEngine,
  target_idx: usize,
  targets: &[(NodeId, Rect)],
) -> bool {
  let (nid, r) = targets[target_idx];
  if r.width + 0.05 >= 24.0 && r.height + 0.05 >= 24.0 {
    return false;
  }
  if r.width < 1.0 || r.height < 1.0 {
    return false;
  }
  let nid_oof = styles.styles.get(nid).is_some_and(|s| s.is_out_of_flow);
  let nid_parent = doc.nodes[nid].parent;
  let (cx, cy) = r.center();
  for (i, &(other_id, other)) in targets.iter().enumerate() {
    if i == target_idx {
      continue;
    }
    if target_pair_collides(doc, styles, nid, cx, cy, nid_oof, nid_parent, other_id, other) {
      return true;
    }
  }
  false
}

/// Sweep-line WCAG 2.2 AA 2.5.8 24px spacing check: sorts `targets` by `rect.y`, maintains running `max_bottom`,
/// and checks only spatially adjacent targets within 24px (avoiding O(N^2) scans on large DOMs).
pub fn find_failing_24px_targets(
  doc: &Document,
  styles: &StyleEngine,
  targets: &mut [(NodeId, Rect)],
) -> Vec<(NodeId, Rect)> {
  targets.sort_by(|a, b| a.1.y.total_cmp(&b.1.y));
  let mut max_bottom = Vec::with_capacity(targets.len());
  let mut running_max = f32::NEG_INFINITY;
  for &(_, r) in targets.iter() {
    let bottom = r.y + r.height;
    if bottom > running_max {
      running_max = bottom;
    }
    max_bottom.push(running_max);
  }

  let mut failing = Vec::new();
  for i in 0..targets.len() {
    let (nid, r) = targets[i];
    if (r.width + 0.05 >= 24.0 && r.height + 0.05 >= 24.0) || r.width < 1.0 || r.height < 1.0 {
      continue;
    }
    let nid_oof = styles.styles.get(nid).is_some_and(|s| s.is_out_of_flow);
    let nid_parent = doc.nodes[nid].parent;
    let (cx, cy) = r.center();
    let mut hit = false;

    for &(other_id, other) in &targets[i + 1..] {
      if other.y - cy >= 24.0 {
        break;
      }
      if target_pair_collides(doc, styles, nid, cx, cy, nid_oof, nid_parent, other_id, other) {
        hit = true;
        break;
      }
    }

    if !hit {
      for j in (0..i).rev() {
        if cy - max_bottom[j] >= 24.0 {
          break;
        }
        let (other_id, other) = targets[j];
        if target_pair_collides(doc, styles, nid, cx, cy, nid_oof, nid_parent, other_id, other) {
          hit = true;
          break;
        }
      }
    }

    if hit {
      failing.push((nid, r));
    }
  }
  failing
}
