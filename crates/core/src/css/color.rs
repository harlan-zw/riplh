//! Zero-dependency CSS Color 4 parser (#hex, rgb, hsl, oklch, oklab, named colors)
//! + alpha compositing + WCAG 2.1 contrast ratio.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgba {
  pub r: f64, // 0..255
  pub g: f64, // 0..255
  pub b: f64, // 0..255
  pub a: f64, // 0..1
}

impl Rgba {
  pub const WHITE: Self = Self { r: 255.0, g: 255.0, b: 255.0, a: 1.0 };
  pub const BLACK: Self = Self { r: 0.0, g: 0.0, b: 0.0, a: 1.0 };
  pub const TRANSPARENT: Self = Self { r: 0.0, g: 0.0, b: 0.0, a: 0.0 };

  pub fn composite_over(self, bg: Self) -> Self {
    if self.a >= 0.999 {
      return self;
    }
    if self.a <= 0.001 {
      return bg;
    }
    let out_a = self.a + bg.a * (1.0 - self.a);
    if out_a <= 0.0001 {
      return Self::TRANSPARENT;
    }
    Self {
      r: (self.r * self.a + bg.r * bg.a * (1.0 - self.a)) / out_a,
      g: (self.g * self.a + bg.g * bg.a * (1.0 - self.a)) / out_a,
      b: (self.b * self.a + bg.b * bg.a * (1.0 - self.a)) / out_a,
      a: out_a,
    }
  }

  pub fn relative_luminance(self) -> f64 {
    fn channel(c: f64) -> f64 {
      let s = (c / 255.0).clamp(0.0, 1.0);
      if s <= 0.03928 {
        s / 12.92
      } else {
        ((s + 0.055) / 1.055).powf(2.4)
      }
    }
    0.2126 * channel(self.r) + 0.7152 * channel(self.g) + 0.0722 * channel(self.b)
  }

  pub fn contrast_ratio(self, bg: Self) -> f64 {
    let fg = self.composite_over(bg);
    let l1 = fg.relative_luminance();
    let l2 = bg.relative_luminance();
    let (hi, lo) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
    (hi + 0.05) / (lo + 0.05)
  }

  pub fn to_hex(self) -> String {
    format!(
      "#{:02x}{:02x}{:02x}",
      self.r.round().clamp(0.0, 255.0) as u8,
      self.g.round().clamp(0.0, 255.0) as u8,
      self.b.round().clamp(0.0, 255.0) as u8
    )
  }
}

pub fn parse_color(raw: &str) -> Option<Rgba> {
  let s = raw.trim().to_ascii_lowercase();
  if s.is_empty() {
    return None;
  }
  if let Some(hex) = s.strip_prefix('#') {
    return parse_hex(hex);
  }
  if s == "transparent" {
    return Some(Rgba::TRANSPARENT);
  }
  if let Some(inner) = strip_fn(&s, "rgb").or_else(|| strip_fn(&s, "rgba")) {
    return parse_rgb(inner);
  }
  if let Some(inner) = strip_fn(&s, "hsl").or_else(|| strip_fn(&s, "hsla")) {
    return parse_hsl(inner);
  }
  if let Some(inner) = strip_fn(&s, "oklch") {
    return parse_oklch(inner);
  }
  if let Some(inner) = strip_fn(&s, "oklab") {
    return parse_oklab(inner);
  }
  if let Some(inner) = strip_fn(&s, "color-mix") {
    return parse_color_mix(inner);
  }
  parse_named_color(&s)
}

/// Parse Tailwind v4 `color-mix(in oklab|srgb, <c1> [<p1>%], <c2> [<p2>%])`.
fn parse_color_mix(inner: &str) -> Option<Rgba> {
  // Split top-level comma-separated arguments (respecting nested parentheses)
  let mut parts: Vec<&str> = Vec::with_capacity(3);
  let mut depth = 0usize;
  let mut start = 0usize;
  for (i, ch) in inner.char_indices() {
    match ch {
      '(' => depth += 1,
      ')' => depth = depth.saturating_sub(1),
      ',' if depth == 0 => {
        parts.push(inner[start..i].trim());
        start = i + 1;
      }
      _ => {}
    }
  }
  parts.push(inner[start..].trim());
  if parts.len() != 3 {
    return None;
  }
  let parse_stop = |stop: &str| -> (Option<Rgba>, Option<f64>) {
    // Split last whitespace-separated token if it ends with '%'
    if let Some(idx) = stop.rfind(|c: char| c.is_ascii_whitespace()) {
      let tail = stop[idx + 1..].trim();
      if let Some(pct_str) = tail.strip_suffix('%')
        && let Ok(pct) = pct_str.parse::<f64>() {
          return (parse_color(stop[..idx].trim()), Some((pct / 100.0).clamp(0.0, 1.0)));
        }
    }
    (parse_color(stop), None)
  };
  let (c1_opt, p1_opt) = parse_stop(parts[1]);
  let (c2_opt, p2_opt) = parse_stop(parts[2]);
  let (c1, c2) = (c1_opt?, c2_opt?);
  let (w1, w2) = match (p1_opt, p2_opt) {
    (Some(a), Some(b)) => (a, b),
    (Some(a), None) => (a, (1.0 - a).max(0.0)),
    (None, Some(b)) => ((1.0 - b).max(0.0), b),
    (None, None) => (0.5, 0.5),
  };
  // Common Tailwind v4 alpha utility: `color-mix(in oklab, <color> 80%, transparent)`
  if c2.a < 0.001 {
    return Some(Rgba { r: c1.r, g: c1.g, b: c1.b, a: (c1.a * w1).clamp(0.0, 1.0) });
  }
  if c1.a < 0.001 {
    return Some(Rgba { r: c2.r, g: c2.g, b: c2.b, a: (c2.a * w2).clamp(0.0, 1.0) });
  }
  let sum = (w1 + w2).max(1e-6);
  let k1 = w1 / sum;
  let k2 = w2 / sum;
  Some(Rgba {
    r: (c1.r * k1 + c2.r * k2).clamp(0.0, 255.0),
    g: (c1.g * k1 + c2.g * k2).clamp(0.0, 255.0),
    b: (c1.b * k1 + c2.b * k2).clamp(0.0, 255.0),
    a: (c1.a * k1 + c2.a * k2).clamp(0.0, 1.0),
  })
}

fn strip_fn<'a>(s: &'a str, name: &str) -> Option<&'a str> {
  let rest = s.strip_prefix(name)?;
  let rest = rest.strip_prefix('(')?;
  rest.strip_suffix(')')
}

fn parse_hex(hex: &str) -> Option<Rgba> {
  let b = hex.as_bytes();
  let hex_nibble = |c: u8| -> Option<u8> {
    match c {
      b'0'..=b'9' => Some(c - b'0'),
      b'a'..=b'f' => Some(c - b'a' + 10),
      b'A'..=b'F' => Some(c - b'A' + 10),
      _ => None,
    }
  };
  let pair = |hi: u8, lo: u8| -> Option<f64> {
    Some(((hex_nibble(hi)? << 4) | hex_nibble(lo)?) as f64)
  };
  match b.len() {
    3 => Some(Rgba {
      r: (hex_nibble(b[0])? * 17) as f64,
      g: (hex_nibble(b[1])? * 17) as f64,
      b: (hex_nibble(b[2])? * 17) as f64,
      a: 1.0,
    }),
    4 => Some(Rgba {
      r: (hex_nibble(b[0])? * 17) as f64,
      g: (hex_nibble(b[1])? * 17) as f64,
      b: (hex_nibble(b[2])? * 17) as f64,
      a: (hex_nibble(b[3])? * 17) as f64 / 255.0,
    }),
    6 => Some(Rgba {
      r: pair(b[0], b[1])?,
      g: pair(b[2], b[3])?,
      b: pair(b[4], b[5])?,
      a: 1.0,
    }),
    8 => Some(Rgba {
      r: pair(b[0], b[1])?,
      g: pair(b[2], b[3])?,
      b: pair(b[4], b[5])?,
      a: pair(b[6], b[7])? / 255.0,
    }),
    _ => None,
  }
}

fn split_color_args(inner: &str) -> (Vec<&str>, Option<&str>) {
  if let Some((left, right)) = inner.split_once('/') {
    let parts: Vec<&str> = left
      .split(|c: char| c == ',' || c.is_ascii_whitespace())
      .filter(|t| !t.is_empty())
      .collect();
    (parts, Some(right.trim()))
  } else {
    let parts: Vec<&str> = inner
      .split(|c: char| c == ',' || c.is_ascii_whitespace())
      .filter(|t| !t.is_empty())
      .collect();
    if parts.len() == 4 {
      (parts[..3].to_vec(), Some(parts[3]))
    } else {
      (parts, None)
    }
  }
}

fn parse_alpha(s: Option<&str>) -> Option<f64> {
  let Some(raw) = s else {
    return Some(1.0);
  };
  let t = raw.trim();
  if let Some(pct) = t.strip_suffix('%') {
    Some((pct.parse::<f64>().ok()? / 100.0).clamp(0.0, 1.0))
  } else {
    Some(t.parse::<f64>().ok()?.clamp(0.0, 1.0))
  }
}

fn parse_rgb(inner: &str) -> Option<Rgba> {
  let (parts, alpha_str) = split_color_args(inner);
  if parts.len() != 3 {
    return None;
  }
  let parse_ch = |t: &str| -> Option<f64> {
    if let Some(pct) = t.strip_suffix('%') {
      Some((pct.parse::<f64>().ok()? * 2.55).clamp(0.0, 255.0))
    } else {
      Some(t.parse::<f64>().ok()?.clamp(0.0, 255.0))
    }
  };
  Some(Rgba {
    r: parse_ch(parts[0])?,
    g: parse_ch(parts[1])?,
    b: parse_ch(parts[2])?,
    a: parse_alpha(alpha_str)?,
  })
}

fn parse_angle_deg(t: &str) -> Option<f64> {
  if let Some(v) = t.strip_suffix("deg") {
    v.parse::<f64>().ok()
  } else if let Some(v) = t.strip_suffix("rad") {
    Some(v.parse::<f64>().ok()? * 180.0 / std::f64::consts::PI)
  } else if let Some(v) = t.strip_suffix("grad") {
    Some(v.parse::<f64>().ok()? * 0.9)
  } else if let Some(v) = t.strip_suffix("turn") {
    Some(v.parse::<f64>().ok()? * 360.0)
  } else {
    t.parse::<f64>().ok()
  }
}

fn parse_hsl(inner: &str) -> Option<Rgba> {
  let (parts, alpha_str) = split_color_args(inner);
  if parts.len() != 3 {
    return None;
  }
  let h = parse_angle_deg(parts[0])?.rem_euclid(360.0);
  let s = (parts[1].strip_suffix('%').unwrap_or(parts[1]).parse::<f64>().ok()? / 100.0).clamp(0.0, 1.0);
  let l = (parts[2].strip_suffix('%').unwrap_or(parts[2]).parse::<f64>().ok()? / 100.0).clamp(0.0, 1.0);
  let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
  let x = c * (1.0 - ((h / 60.0) % 2.0 - 1.0).abs());
  let m = l - c / 2.0;
  let (r1, g1, b1) = match h {
    h if h < 60.0 => (c, x, 0.0),
    h if h < 120.0 => (x, c, 0.0),
    h if h < 180.0 => (0.0, c, x),
    h if h < 240.0 => (0.0, x, c),
    h if h < 300.0 => (x, 0.0, c),
    _ => (c, 0.0, x),
  };
  Some(Rgba {
    r: ((r1 + m) * 255.0).clamp(0.0, 255.0),
    g: ((g1 + m) * 255.0).clamp(0.0, 255.0),
    b: ((b1 + m) * 255.0).clamp(0.0, 255.0),
    a: parse_alpha(alpha_str)?,
  })
}

fn parse_oklch(inner: &str) -> Option<Rgba> {
  let (parts, alpha_str) = split_color_args(inner);
  if parts.len() != 3 {
    return None;
  }
  let l = if let Some(pct) = parts[0].strip_suffix('%') {
    pct.parse::<f64>().ok()? / 100.0
  } else {
    parts[0].parse::<f64>().ok()?
  };
  let c = if let Some(pct) = parts[1].strip_suffix('%') {
    pct.parse::<f64>().ok()? * 0.004
  } else {
    parts[1].parse::<f64>().ok()?
  };
  let h_deg = if parts[2] == "none" {
    0.0
  } else {
    parse_angle_deg(parts[2])?
  };
  let h_rad = h_deg.to_radians();
  let a = c * h_rad.cos();
  let b = c * h_rad.sin();
  oklab_to_rgba(l, a, b, parse_alpha(alpha_str)?)
}

fn parse_oklab(inner: &str) -> Option<Rgba> {
  let (parts, alpha_str) = split_color_args(inner);
  if parts.len() != 3 {
    return None;
  }
  let l = if let Some(pct) = parts[0].strip_suffix('%') {
    pct.parse::<f64>().ok()? / 100.0
  } else {
    parts[0].parse::<f64>().ok()?
  };
  let parse_ab = |t: &str| -> Option<f64> {
    if let Some(pct) = t.strip_suffix('%') {
      Some(pct.parse::<f64>().ok()? * 0.004)
    } else {
      t.parse::<f64>().ok()
    }
  };
  oklab_to_rgba(l, parse_ab(parts[1])?, parse_ab(parts[2])?, parse_alpha(alpha_str)?)
}

fn oklab_to_rgba(l: f64, a: f64, b: f64, alpha: f64) -> Option<Rgba> {
  let l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  let m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  let s_ = l - 0.0894841775 * a - 1.2914855480 * b;

  let l3 = l_ * l_ * l_;
  let m3 = m_ * m_ * m_;
  let s3 = s_ * s_ * s_;

  let r_lin = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  let g_lin = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  let b_lin = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3;

  fn gamma(c: f64) -> f64 {
    let clamped = c.clamp(0.0, 1.0);
    let srgb = if clamped <= 0.0031308 {
      12.92 * clamped
    } else {
      1.055 * clamped.powf(1.0 / 2.4) - 0.055
    };
    (srgb * 255.0).clamp(0.0, 255.0)
  }

  Some(Rgba {
    r: gamma(r_lin),
    g: gamma(g_lin),
    b: gamma(b_lin),
    a: alpha,
  })
}

fn parse_named_color(name: &str) -> Option<Rgba> {
  let hex = match name {
    "black" => "000000",
    "white" => "ffffff",
    "red" => "ff0000",
    "green" => "008000",
    "blue" => "0000ff",
    "yellow" => "ffff00",
    "cyan" | "aqua" => "00ffff",
    "magenta" | "fuchsia" => "ff00ff",
    "gray" | "grey" => "808080",
    "silver" => "c0c0c0",
    "maroon" => "800000",
    "olive" => "808000",
    "lime" => "00ff00",
    "teal" => "008080",
    "navy" => "000080",
    "purple" => "800080",
    "orange" => "ffa500",
    "pink" => "ffc0cb",
    "brown" => "a52a2a",
    "gold" => "ffd700",
    "indigo" => "4b0082",
    "violet" => "ee82ee",
    "coral" => "ff7f50",
    "crimson" => "dc143c",
    "darkblue" => "00008b",
    "darkgray" | "darkgrey" => "a9a9a9",
    "darkgreen" => "006400",
    "darkred" => "8b0000",
    "dimgray" | "dimgrey" => "696969",
    "dodgerblue" => "1e90ff",
    "firebrick" => "b22222",
    "forestgreen" => "228b22",
    "gainsboro" => "dcdcdc",
    "ghostwhite" => "f8f8ff",
    "lightgray" | "lightgrey" => "d3d3d3",
    "lightblue" => "add8e6",
    "lightgreen" => "90ee90",
    "lightyellow" => "ffffe0",
    "linen" => "faf0e6",
    "midnightblue" => "191970",
    "mintcream" => "f5fffa",
    "rebeccapurple" => "663399",
    "royalblue" => "4169e1",
    "salmon" => "fa8072",
    "seagreen" => "2e8b57",
    "sienna" => "a0522d",
    "skyblue" => "87ceeb",
    "slateblue" => "6a5acd",
    "slategray" | "slategrey" => "708090",
    "snow" => "fffafa",
    "steelblue" => "4682b4",
    "tan" => "d2b48c",
    "tomato" => "ff6347",
    "turquoise" => "40e0d0",
    "wheat" => "f5deb3",
    "whitesmoke" => "f5f5f5",
    _ => return None,
  };
  parse_hex(hex)
}
