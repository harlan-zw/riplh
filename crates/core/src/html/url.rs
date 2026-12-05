//! Minimal zero-dependency URL parsing and resolution for SEO/A11y/Perf audits.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUrl {
  pub scheme: String,
  pub host: String,
  pub port: Option<u16>,
  pub path: String,
  pub query: Option<String>,
  pub fragment: Option<String>,
}

impl ParsedUrl {
  pub fn parse(raw: &str) -> Option<Self> {
    let s = raw.trim();
    let colon = s.find(':')?;
    let scheme = &s[..colon];
    if scheme.is_empty()
      || !scheme.as_bytes()[0].is_ascii_alphabetic()
      || !scheme
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'-' || b == b'.')
    {
      return None;
    }
    let scheme_lower = scheme.to_ascii_lowercase();
    let rest = &s[colon + 1..];
    if !rest.starts_with("//") {
      return None;
    }
    let after_slashes = &rest[2..];

    let (before_frag, fragment) = match after_slashes.find('#') {
      Some(i) => (&after_slashes[..i], Some(after_slashes[i + 1..].to_string())),
      None => (after_slashes, None),
    };
    let (before_query, query) = match before_frag.find('?') {
      Some(i) => (&before_frag[..i], Some(before_frag[i + 1..].to_string())),
      None => (before_frag, None),
    };
    let (authority, path_raw) = match before_query.find('/') {
      Some(i) => (&before_query[..i], &before_query[i..]),
      None => (before_query, "/"),
    };
    if authority.is_empty() {
      return None;
    }
    // Strip userinfo if present
    let host_port = match authority.rfind('@') {
      Some(i) => &authority[i + 1..],
      None => authority,
    };
    if host_port.is_empty() {
      return None;
    }

    let (host, port) = if host_port.starts_with('[') {
      // IPv6 literal
      let end_bracket = host_port.find(']')?;
      let h = host_port[..=end_bracket].to_ascii_lowercase();
      let p = if host_port[end_bracket + 1..].starts_with(':') {
        Some(host_port[end_bracket + 2..].parse::<u16>().ok()?)
      } else {
        None
      };
      (h, p)
    } else if let Some(idx) = host_port.rfind(':') {
      let h = host_port[..idx].to_ascii_lowercase();
      let port_str = &host_port[idx + 1..];
      if port_str.is_empty() {
        (h, None)
      } else {
        (h, Some(port_str.parse::<u16>().ok()?))
      }
    } else {
      (host_port.to_ascii_lowercase(), None)
    };

    if host.is_empty() || host.bytes().any(|b| b.is_ascii_whitespace()) {
      return None;
    }

    // Normalize default ports
    let port = match (scheme_lower.as_str(), port) {
      ("http", Some(80)) | ("https", Some(443)) => None,
      (_, p) => p,
    };

    let path = normalize_dot_segments(path_raw);

    Some(Self {
      scheme: scheme_lower,
      host,
      port,
      path,
      query,
      fragment,
    })
  }

  pub fn origin(&self) -> String {
    match self.port {
      Some(p) => format!("{}://{}:{}", self.scheme, self.host, p),
      None => format!("{}://{}", self.scheme, self.host),
    }
  }

  pub fn href(&self) -> String {
    let mut out = self.origin();
    out.push_str(&self.path);
    if let Some(q) = &self.query {
      out.push('?');
      out.push_str(q);
    }
    if let Some(f) = &self.fragment {
      out.push('#');
      out.push_str(f);
    }
    out
  }

  pub fn href_without_fragment(&self) -> String {
    let mut out = self.origin();
    out.push_str(&self.path);
    if let Some(q) = &self.query {
      out.push('?');
      out.push_str(q);
    }
    out
  }

  pub fn is_http_or_https(&self) -> bool {
    self.scheme == "http" || self.scheme == "https"
  }

  pub fn resolve(&self, raw: &str) -> Option<Self> {
    let s = raw.trim();
    if s.is_empty() {
      return Some(self.clone());
    }
    // Check if absolute URL with scheme
    if let Some(colon) = s.find(':') {
      let scheme = &s[..colon];
      if !scheme.is_empty()
        && scheme.as_bytes()[0].is_ascii_alphabetic()
        && scheme
          .bytes()
          .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'-' || b == b'.')
      {
        return Self::parse(s);
      }
    }
    // Protocol-relative URL
    if s.starts_with("//") {
      return Self::parse(&format!("{}:{}", self.scheme, s));
    }
    // Fragment-only
    if let Some(frag) = s.strip_prefix('#') {
      let mut cloned = self.clone();
      cloned.fragment = Some(frag.to_string());
      return Some(cloned);
    }
    // Query-only
    if let Some(rest) = s.strip_prefix('?') {
      let (q, f) = match rest.find('#') {
        Some(i) => (&rest[..i], Some(rest[i + 1..].to_string())),
        None => (rest, None),
      };
      let mut cloned = self.clone();
      cloned.query = Some(q.to_string());
      cloned.fragment = f;
      return Some(cloned);
    }

    let (before_frag, fragment) = match s.find('#') {
      Some(i) => (&s[..i], Some(s[i + 1..].to_string())),
      None => (s, None),
    };
    let (path_part, query) = match before_frag.find('?') {
      Some(i) => (&before_frag[..i], Some(before_frag[i + 1..].to_string())),
      None => (before_frag, None),
    };

    let combined_path = if path_part.starts_with('/') {
      path_part.to_string()
    } else {
      let base_dir = match self.path.rfind('/') {
        Some(i) => &self.path[..=i],
        None => "/",
      };
      format!("{}{}", base_dir, path_part)
    };

    Some(Self {
      scheme: self.scheme.clone(),
      host: self.host.clone(),
      port: self.port,
      path: normalize_dot_segments(&combined_path),
      query,
      fragment,
    })
  }
}

pub(crate) fn resolve_stylesheet_url(base: Option<&ParsedUrl>, href: &str) -> Option<String> {
  let href = href.trim();
  if href.is_empty() || href.starts_with("data:") {
    return None;
  }
  Some(base.and_then(|url| url.resolve(href)).or_else(|| ParsedUrl::parse(href))
    .map(|url| url.href())
    .unwrap_or_else(|| href.to_string()))
}

pub fn is_valid_absolute_url(raw: &str) -> bool {
  let s = raw.trim();
  if ParsedUrl::parse(s).is_some() {
    return true;
  }
  // Allow other valid RFC 3986 schemes like mailto:, tel:, data:
  if let Some(colon) = s.find(':') {
    let scheme = &s[..colon];
    if !scheme.is_empty()
      && scheme.as_bytes()[0].is_ascii_alphabetic()
      && scheme
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'-' || b == b'.')
    {
      return true;
    }
  }
  false
}

pub fn is_fully_qualified_http(raw: &str) -> bool {
  let lower = raw.trim().to_ascii_lowercase();
  lower.starts_with("http://") || lower.starts_with("https://")
}

fn normalize_dot_segments(path: &str) -> String {
  if !path.contains("/.") && !path.ends_with("/.") {
    return if path.is_empty() {
      "/".to_string()
    } else {
      path.to_string()
    };
  }
  let trailing_slash = path.ends_with('/') || path.ends_with("/.") || path.ends_with("/..");
  let mut stack: Vec<&str> = Vec::new();
  for seg in path.split('/') {
    match seg {
      "" | "." => {}
      ".." => {
        stack.pop();
      }
      other => stack.push(other),
    }
  }
  let mut out = String::from("/");
  out.push_str(&stack.join("/"));
  if trailing_slash && !out.ends_with('/') {
    out.push('/');
  }
  out
}
