//! Compact WAI-ARIA 1.2 specification table + BCP-47 primary language subtags.

use crate::html::ElementData;

pub const VALID_ROLES: &[&str] = &[
  "alert", "alertdialog", "application", "article", "banner", "blockquote", "button",
  "caption", "cell", "checkbox", "code", "columnheader", "combobox", "complementary",
  "contentinfo", "definition", "deletion", "dialog", "directory", "document", "emphasis",
  "feed", "figure", "form", "generic", "grid", "gridcell", "group", "heading", "img",
  "insertion", "link", "list", "listbox", "listitem", "log", "main", "mark", "marquee",
  "math", "menu", "menubar", "menuitem", "menuitemcheckbox", "menuitemradio", "meter",
  "navigation", "none", "note", "option", "paragraph", "presentation", "progressbar",
  "radio", "radiogroup", "region", "row", "rowgroup", "rowheader", "scrollbar", "search",
  "searchbox", "separator", "slider", "spinbutton", "status", "strong", "subscript",
  "superscript", "switch", "tab", "table", "tablist", "tabpanel", "term", "textbox",
  "time", "timer", "toolbar", "tooltip", "tree", "treegrid", "treeitem",
];

pub const DEPRECATED_ROLES: &[&str] = &["directory"];

pub const VALID_ARIA_ATTRS: &[&str] = &[
  "aria-activedescendant", "aria-atomic", "aria-autocomplete", "aria-braillelabel",
  "aria-brailleroledescription", "aria-busy", "aria-checked", "aria-colcount",
  "aria-colindex", "aria-colindextext", "aria-colspan", "aria-controls", "aria-current",
  "aria-describedby", "aria-description", "aria-details", "aria-disabled", "aria-dropeffect",
  "aria-errormessage", "aria-expanded", "aria-flowto", "aria-grabbed", "aria-haspopup",
  "aria-hidden", "aria-invalid", "aria-keyshortcuts", "aria-label", "aria-labelledby",
  "aria-level", "aria-live", "aria-modal", "aria-multiline", "aria-multiselectable",
  "aria-orientation", "aria-owns", "aria-placeholder", "aria-posinset", "aria-pressed",
  "aria-readonly", "aria-relevant", "aria-required", "aria-roledescription", "aria-rowcount",
  "aria-rowindex", "aria-rowindextext", "aria-rowspan", "aria-selected", "aria-setsize",
  "aria-sort", "aria-valuemax", "aria-valuemin", "aria-valuenow", "aria-valuetext",
];

pub const GLOBAL_ARIA_ATTRS: &[&str] = &[
  "aria-atomic", "aria-braillelabel", "aria-brailleroledescription", "aria-busy",
  "aria-controls", "aria-current", "aria-describedby", "aria-description", "aria-details",
  "aria-disabled", "aria-dropeffect", "aria-errormessage", "aria-flowto", "aria-grabbed",
  "aria-haspopup", "aria-hidden", "aria-invalid", "aria-keyshortcuts", "aria-label",
  "aria-labelledby", "aria-live", "aria-owns", "aria-relevant", "aria-roledescription",
];

/// Roles that prohibit aria-label and aria-labelledby (WAI-ARIA 1.2 nameFrom: prohibited).
pub const NAME_PROHIBITED_ROLES: &[&str] = &[
  "caption", "code", "deletion", "emphasis", "generic", "insertion", "mark",
  "none", "paragraph", "presentation", "strong", "subscript", "superscript",
];

pub fn is_valid_role(role: &str) -> bool {
  VALID_ROLES.binary_search(&role).is_ok()
}

pub fn is_deprecated_role(role: &str) -> bool {
  DEPRECATED_ROLES.contains(&role)
}

pub fn is_valid_aria_attr(attr: &str) -> bool {
  VALID_ARIA_ATTRS.binary_search(&attr).is_ok()
}

/// Return required attributes for a role (exact axe-core `aria-required-attr`).
pub fn required_attrs_for_role(role: &str) -> &'static [&'static str] {
  match role {
    "checkbox" | "switch" | "menuitemcheckbox" | "menuitemradio" => &["aria-checked"],
    "combobox" => &["aria-controls", "aria-expanded"],
    "heading" => &["aria-level"],
    "meter" | "slider" | "scrollbar" => &["aria-valuenow"],
    "radio" => &["aria-checked"],
    "separator" => &[], // focusable separator requires aria-valuenow
    _ => &[],
  }
}

/// Return required owning parent roles (any of these).
pub fn required_parent_roles(role: &str) -> &'static [&'static str] {
  match role {
    "caption" => &["figure", "grid", "table", "treegrid"],
    "cell" | "columnheader" | "rowheader" => &["row"],
    "gridcell" => &["row"],
    "listitem" => &["list"],
    "menuitem" | "menuitemcheckbox" | "menuitemradio" => &["menu", "menubar", "group"],
    "option" => &["listbox", "group"],
    "row" => &["grid", "rowgroup", "table", "treegrid"],
    "rowgroup" => &["grid", "table", "treegrid"],
    "tab" => &["tablist"],
    "treeitem" => &["tree", "group"],
    _ => &[],
  }
}

/// Return required owned child roles (at least one descendant with one of these roles).
pub fn required_child_roles(role: &str) -> &'static [&'static str] {
  match role {
    "feed" => &["article"],
    "grid" | "table" | "treegrid" => &["row", "rowgroup"],
    "list" => &["listitem", "group"],
    "listbox" => &["option", "group"],
    "menu" | "menubar" => &["menuitem", "menuitemcheckbox", "menuitemradio", "group"],
    "radiogroup" => &["radio"],
    "row" => &["cell", "columnheader", "gridcell", "rowheader"],
    "rowgroup" => &["row"],
    "tablist" => &["tab"],
    "tree" => &["treeitem", "group"],
    _ => &[],
  }
}

/// Extra role-specific allowed ARIA attributes beyond global attributes (synced with axe-core `ariaRoles`).
pub fn role_specific_allowed_attrs(role: &str) -> &'static [&'static str] {
  match role {
    "button" => &["aria-expanded", "aria-pressed"],
    "checkbox" | "menuitemcheckbox" | "switch" => &[
      "aria-checked", "aria-expanded", "aria-readonly", "aria-required",
    ],
    "radio" | "menuitemradio" => &[
      "aria-checked", "aria-expanded", "aria-posinset", "aria-required", "aria-setsize",
    ],
    "combobox" => &[
      "aria-activedescendant", "aria-autocomplete", "aria-expanded", "aria-orientation",
      "aria-owns", "aria-readonly", "aria-required",
    ],
    "heading" => &["aria-expanded", "aria-level"],
    "link" => &["aria-expanded"],
    "listbox" => &[
      "aria-activedescendant", "aria-expanded", "aria-multiselectable", "aria-orientation",
      "aria-readonly", "aria-required",
    ],
    "option" => &["aria-checked", "aria-posinset", "aria-selected", "aria-setsize"],
    "tab" => &["aria-expanded", "aria-posinset", "aria-selected", "aria-setsize"],
    "tablist" => &[
      "aria-activedescendant", "aria-expanded", "aria-level", "aria-multiselectable",
      "aria-orientation",
    ],
    "textbox" | "searchbox" => &[
      "aria-activedescendant", "aria-autocomplete", "aria-multiline", "aria-placeholder",
      "aria-readonly", "aria-required",
    ],
    "slider" | "spinbutton" => &[
      "aria-activedescendant", "aria-orientation", "aria-readonly", "aria-required",
      "aria-valuemax", "aria-valuemin", "aria-valuenow", "aria-valuetext",
    ],
    "progressbar" | "meter" => &[
      "aria-expanded", "aria-valuemax", "aria-valuemin", "aria-valuenow", "aria-valuetext",
    ],
    "scrollbar" => &[
      "aria-orientation", "aria-valuemax", "aria-valuemin", "aria-valuenow", "aria-valuetext",
    ],
    "separator" => &[
      "aria-orientation", "aria-valuemax", "aria-valuemin", "aria-valuenow", "aria-valuetext",
    ],
    "dialog" | "alertdialog" => &["aria-expanded", "aria-modal"],
    "grid" | "treegrid" => &[
      "aria-activedescendant", "aria-colcount", "aria-expanded", "aria-level",
      "aria-multiselectable", "aria-readonly", "aria-rowcount",
    ],
    "table" => &["aria-colcount", "aria-expanded", "aria-rowcount"],
    "row" => &[
      "aria-activedescendant", "aria-colindex", "aria-expanded", "aria-level", "aria-posinset",
      "aria-rowindex", "aria-selected", "aria-setsize",
    ],
    "cell" | "gridcell" | "columnheader" | "rowheader" => &[
      "aria-colindex", "aria-colindextext", "aria-colspan", "aria-expanded", "aria-readonly",
      "aria-required", "aria-rowindex", "aria-rowindextext", "aria-rowspan", "aria-selected",
      "aria-sort",
    ],
    "tree" => &[
      "aria-activedescendant", "aria-expanded", "aria-multiselectable", "aria-orientation",
      "aria-required",
    ],
    "treeitem" => &[
      "aria-checked", "aria-expanded", "aria-level", "aria-posinset", "aria-selected",
      "aria-setsize",
    ],
    "menu" | "menubar" | "toolbar" => &["aria-activedescendant", "aria-expanded", "aria-orientation"],
    "menuitem" => &["aria-expanded", "aria-posinset", "aria-setsize"],
    "radiogroup" => &[
      "aria-activedescendant", "aria-expanded", "aria-orientation", "aria-readonly",
      "aria-required",
    ],
    "listitem" => &["aria-expanded", "aria-level", "aria-posinset", "aria-setsize"],
    "article" => &["aria-expanded", "aria-posinset", "aria-setsize"],
    "application" => &["aria-activedescendant", "aria-expanded"],
    "group" => &["aria-activedescendant", "aria-expanded"],
    "alert" | "banner" | "complementary" | "contentinfo" | "definition" | "directory"
    | "document" | "feed" | "figure" | "form" | "img" | "list" | "log" | "main" | "marquee"
    | "math" | "navigation" | "note" | "region" | "search" | "status" | "tabpanel" | "term"
    | "timer" | "tooltip" => &["aria-expanded"],
    _ => &[],
  }
}

pub fn is_attr_allowed_for_role(attr: &str, role: Option<&str>) -> bool {
  // Exact axe-core `allowedAttr`: global attrs (including aria-label/labelledby) are always allowed here;
  // prohibited naming is checked strictly by `aria-prohibited-attr`.
  if GLOBAL_ARIA_ATTRS.contains(&attr) {
    return true;
  }
  match role {
    Some(r) => role_specific_allowed_attrs(r).contains(&attr),
    None => false,
  }
}

/// Validate ARIA attribute value syntax per WAI-ARIA 1.2.
pub fn is_valid_aria_attr_value(attr: &str, raw_val: &str) -> bool {
  let val = raw_val.trim();
  match attr {
    // Boolean
    "aria-atomic" | "aria-busy" | "aria-disabled" | "aria-hidden" | "aria-modal"
    | "aria-multiline" | "aria-multiselectable" | "aria-readonly" | "aria-required" => {
      matches!(val, "true" | "false")
    }
    // Tristate
    "aria-checked" | "aria-pressed" => {
      matches!(val, "true" | "false" | "mixed" | "undefined")
    }
    // Boolean / undefined
    "aria-expanded" | "aria-grabbed" | "aria-selected" => {
      matches!(val, "true" | "false" | "undefined")
    }
    // Token enums
    "aria-autocomplete" => matches!(val, "inline" | "list" | "both" | "none"),
    "aria-current" => matches!(val, "page" | "step" | "location" | "date" | "time" | "true" | "false"),
    "aria-haspopup" => matches!(val, "false" | "true" | "menu" | "listbox" | "tree" | "grid" | "dialog"),
    "aria-invalid" => matches!(val, "grammar" | "false" | "spelling" | "true"),
    "aria-live" => matches!(val, "assertive" | "off" | "polite"),
    "aria-orientation" => matches!(val, "horizontal" | "undefined" | "vertical"),
    "aria-sort" => matches!(val, "ascending" | "descending" | "none" | "other"),
    "aria-relevant" => {
      !val.is_empty()
        && val
          .split_ascii_whitespace()
          .all(|t| matches!(t, "additions" | "all" | "removals" | "text"))
    }
    "aria-dropeffect" => {
      !val.is_empty()
        && val
          .split_ascii_whitespace()
          .all(|t| matches!(t, "copy" | "execute" | "link" | "move" | "none" | "popup"))
    }
    // Integers
    "aria-colcount" | "aria-rowcount" | "aria-setsize" => val.parse::<i64>().is_ok_and(|n| n >= -1),
    "aria-colindex" | "aria-colspan" | "aria-level" | "aria-posinset" | "aria-rowindex"
    | "aria-rowspan" => val.parse::<i64>().is_ok_and(|n| n >= 1),
    // Numbers
    "aria-valuemax" | "aria-valuemin" | "aria-valuenow" => val.parse::<f64>().is_ok_and(|n| n.is_finite()),
    // IDREF / IDREFS: axe-core 4.10 allows empty string (e.g. closed Reka UI aria-controls="")
    "aria-activedescendant" | "aria-controls" | "aria-describedby" | "aria-details"
    | "aria-errormessage" | "aria-flowto" | "aria-labelledby" | "aria-owns" => true,
    // Strings
    _ => true,
  }
}

/// Resolve effective ARIA role (explicit `role` attribute or HTML implicit role).
pub fn effective_role(el: &ElementData) -> Option<&'static str> {
  if let Some(explicit) = el.attr("role") {
    for tok in explicit.split_ascii_whitespace() {
      let lower = tok.trim().to_ascii_lowercase();
      if let Ok(idx) = VALID_ROLES.binary_search(&lower.as_str()) {
        return Some(VALID_ROLES[idx]);
      }
    }
  }
  implicit_role(el)
}

pub fn implicit_role(el: &ElementData) -> Option<&'static str> {
  match el.tag.as_str() {
    "a" | "area" => el.has_attr("href").then_some("link"),
    "article" => Some("article"),
    "aside" => Some("complementary"),
    "blockquote" => Some("blockquote"),
    "button" => Some("button"),
    "caption" => Some("caption"),
    "code" => Some("code"),
    "datalist" => Some("listbox"),
    "dd" => Some("definition"),
    "del" => Some("deletion"),
    "dfn" | "dt" => Some("term"),
    "dialog" => Some("dialog"),
    "em" => Some("emphasis"),
    "fieldset" => Some("group"),
    "figure" => Some("figure"),
    "footer" => Some("contentinfo"),
    "form" => Some("form"),
    "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => Some("heading"),
    "header" => Some("banner"),
    "hr" => Some("separator"),
    "img" => {
      if el.attr("alt") == Some("") {
        Some("presentation")
      } else {
        Some("img")
      }
    }
    "input" => match el.attr("type").unwrap_or("text").to_ascii_lowercase().as_str() {
      "button" | "image" | "reset" | "submit" => Some("button"),
      "checkbox" => Some("checkbox"),
      "radio" => Some("radio"),
      "range" => Some("slider"),
      "number" => Some("spinbutton"),
      "search" => Some("searchbox"),
      "hidden" => None,
      _ => Some("textbox"),
    },
    "ins" => Some("insertion"),
    "li" => Some("listitem"),
    "main" => Some("main"),
    "mark" => Some("mark"),
    "math" => Some("math"),
    "menu" | "ol" | "ul" => Some("list"),
    "meter" => Some("meter"),
    "nav" => Some("navigation"),
    "optgroup" => Some("group"),
    "option" => Some("option"),
    "output" => Some("status"),
    "p" => Some("paragraph"),
    "progress" => Some("progressbar"),
    "search" => Some("search"),
    "section" => Some("region"),
    "select" => {
      if el.has_attr("multiple") || el.attr("size").and_then(|s| s.parse::<u32>().ok()).unwrap_or(1) > 1 {
        Some("listbox")
      } else {
        Some("combobox")
      }
    }
    "strong" => Some("strong"),
    "sub" => Some("subscript"),
    "summary" => Some("button"),
    "sup" => Some("superscript"),
    "table" => Some("table"),
    "tbody" | "tfoot" | "thead" => Some("rowgroup"),
    "td" => Some("cell"),
    "textarea" => Some("textbox"),
    "th" => Some("columnheader"),
    "time" => Some("time"),
    "tr" => Some("row"),
    "div" | "span" => Some("generic"),
    _ => None,
  }
}

/// Primary ISO 639-1 (2-letter) & common ISO 639-2/3 language subtags (BCP 47).
pub const VALID_LANG_SUBTAGS: &[&str] = &[
  "aa", "ab", "ae", "af", "ak", "am", "an", "ar", "as", "av", "ay", "az",
  "ba", "be", "bg", "bh", "bi", "bm", "bn", "bo", "br", "bs",
  "ca", "ce", "ch", "co", "cr", "cs", "cu", "cv", "cy",
  "da", "de", "dv", "dz",
  "ee", "el", "en", "eo", "es", "et", "eu",
  "fa", "ff", "fi", "fj", "fo", "fr", "fy",
  "ga", "gd", "gl", "gn", "gu", "gv",
  "ha", "he", "hi", "ho", "hr", "ht", "hu", "hy", "hz",
  "ia", "id", "ie", "ig", "ii", "ik", "in", "io", "is", "it", "iu", "iw",
  "ja", "ji", "jv", "jw",
  "ka", "kg", "ki", "kj", "kk", "kl", "km", "kn", "ko", "kr", "ks", "ku", "kv", "kw", "ky",
  "la", "lb", "lg", "li", "ln", "lo", "lt", "lu", "lv",
  "mg", "mh", "mi", "mk", "ml", "mn", "mo", "mr", "ms", "mt", "my",
  "na", "nb", "nd", "ne", "ng", "nl", "nn", "no", "nr", "nv", "ny",
  "oc", "oj", "om", "or", "os",
  "pa", "pi", "pl", "ps", "pt",
  "qu",
  "rm", "rn", "ro", "ru", "rw",
  "sa", "sc", "sd", "se", "sg", "sh", "si", "sk", "sl", "sm", "sn", "so", "sq", "sr", "ss", "st", "su", "sv", "sw",
  "ta", "te", "tg", "th", "ti", "tk", "tl", "tn", "to", "tr", "ts", "tt", "tw", "ty",
  "ug", "uk", "ur", "uz",
  "ve", "vi", "vo",
  "wa", "wo",
  "xh",
  "yi", "yo",
  "za", "zh", "zu",
  // Common 3-letter ISO 639-2/3 subtags (including Wikimedia & BCP-47 languages)
  "ace", "ady", "alt", "ami", "ang", "anp", "arc", "ary", "arz", "ast", "atj", "avk", "awa", "azb",
  "bal", "ban", "bar", "bbc", "bcl", "bew", "bho", "bjn", "blk", "bpy", "bug", "bxr",
  "cdo", "ceb", "chr", "chy", "ckb", "cmn", "crh", "csb",
  "dag", "dga", "din", "diq", "dsb", "dtp", "dty",
  "eml", "ext",
  "fat", "fil", "fon", "frp", "frr", "fur",
  "gag", "gan", "gcr", "glk", "gom", "gor", "got", "gpe", "gsw", "guc", "gur", "guw",
  "hak", "haw", "hif", "hmn", "hsb", "hyw",
  "iba", "ilo", "inh", "isv",
  "jam", "jbo",
  "kaa", "kab", "kbd", "kbp", "kcg", "kge", "koi", "krc", "ksh", "kus",
  "lad", "lbe", "lez", "lfn", "lij", "lld", "lmo", "ltg", "lzh",
  "mad", "mai", "mdf", "mhr", "min", "mni", "mnw", "mos", "mrj", "mwl", "myv", "mzn",
  "nah", "nan", "nap", "nds", "new", "nia", "nov", "nqo", "nrm", "nso",
  "olo",
  "pag", "pam", "pap", "pcd", "pcm", "pdc", "pfl", "pih", "pms", "pnb", "pnt", "prs", "pwn",
  "rki", "rmy", "rsk", "rue",
  "sah", "sat", "scn", "sco", "shi", "shn", "skr", "smn", "srd", "srn", "stq", "syl", "szl",
  "tay", "tcy", "tdd", "tet", "tig", "tly", "tok", "tpi", "trv", "tum", "tyv",
  "udm",
  "vec", "vep", "vls", "vro",
  "war", "wuu",
  "xal", "xmf",
  "yue",
  "zbl", "zea", "zgh",
];

pub fn is_valid_bcp47_lang(raw: &str) -> bool {
  let trimmed = raw.trim();
  if trimmed.is_empty() {
    return false;
  }
  let parts: Vec<&str> = trimmed.split('-').collect();
  let primary = parts[0].to_ascii_lowercase();
  if !VALID_LANG_SUBTAGS.contains(&primary.as_str()) {
    return false;
  }
  // Subtags must be ASCII alphanumeric (1-8 chars)
  for sub in &parts[1..] {
    if sub.is_empty() || sub.len() > 8 || !sub.bytes().all(|b| b.is_ascii_alphanumeric()) {
      return false;
    }
  }
  true
}
