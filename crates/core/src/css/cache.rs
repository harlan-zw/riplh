//! Bounded process-wide LRU cache of parsed external CSS stylesheets (`css-cache` feature).
//!
//! External stylesheets are parsed once into a viewport- and DOM-independent `Arc<ParsedSheet>`
//! without ever holding the cache `Mutex` during parsing. Sibling pages on a site crawl can pass
//! only `contentHash` (with empty `content`), avoiding redundant JSON copies and CSS re-parsing.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use super::engine::{ParsedSheet, parse_sheet_for_cache};

const MAX_ENTRIES: usize = 256;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_SINGLE_SHEET_BYTES: usize = 32 * 1024 * 1024;

// Compile-time guarantee that `ParsedSheet` can safely live in `Arc` across libuv worker threads.
fn assert_send_sync<T: Send + Sync>() {}
const _: fn() = assert_send_sync::<ParsedSheet>;

struct CacheEntry {
  sheet: Arc<ParsedSheet>,
  bytes: usize,
  last_used: u64,
}

#[derive(Default)]
struct LruState {
  entries: HashMap<String, CacheEntry>,
  total_bytes: usize,
  clock: u64,
}

impl LruState {
  fn touch(&mut self, hash: &str) -> Option<Arc<ParsedSheet>> {
    let entry = self.entries.get_mut(hash)?;
    self.clock = self.clock.wrapping_add(1);
    entry.last_used = self.clock;
    Some(Arc::clone(&entry.sheet))
  }

  fn insert_with_limits(
    &mut self,
    hash: String,
    sheet: Arc<ParsedSheet>,
    max_entries: usize,
    max_bytes: usize,
    max_single_bytes: usize,
  ) {
    let bytes = sheet.approx_heap_bytes;
    if bytes > max_single_bytes {
      return;
    }
    if let Some(existing) = self.entries.get_mut(&hash) {
      self.clock = self.clock.wrapping_add(1);
      existing.last_used = self.clock;
      return;
    }
    self.clock = self.clock.wrapping_add(1);
    let stamp = self.clock;
    self.total_bytes = self.total_bytes.saturating_add(bytes);
    self.entries.insert(hash, CacheEntry { sheet, bytes, last_used: stamp });
    while self.entries.len() > max_entries || (self.total_bytes > max_bytes && self.entries.len() > 1) {
      let Some(victim_key) = self
        .entries
        .iter()
        .min_by_key(|(_, entry)| entry.last_used)
        .map(|(k, _)| k.clone())
      else {
        break;
      };
      if let Some(removed) = self.entries.remove(&victim_key) {
        self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
      }
    }
  }
}

static CACHE: OnceLock<Mutex<LruState>> = OnceLock::new();

fn lock_cache() -> std::sync::MutexGuard<'static, LruState> {
  CACHE
    .get_or_init(|| Mutex::new(LruState::default()))
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Deterministic zero-dependency 128-bit content hash (`"{len}:{h1:016x}{h2:016x}"`).
pub fn hash_stylesheet(content: &str) -> String {
  let bytes = content.as_bytes();
  let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
  let mut h2: u64 = 0x8422_2325_cbf2_9ce4;
  for &b in bytes {
    h1 ^= u64::from(b);
    h1 = h1.wrapping_mul(0x0000_0100_0000_01b3);
    h2 ^= u64::from(b).wrapping_add(0x9e);
    h2 = h2.wrapping_mul(0x0000_0100_0000_01b3).rotate_left(13);
  }
  format!("{}:{h1:016x}{h2:016x}", bytes.len())
}

/// Parse (if not already cached) and register a stylesheet in the process-wide LRU cache.
/// Returns its stable content hash for subsequent hash-only sibling page audits.
pub fn register_stylesheet(content: &str) -> String {
  let hash = hash_stylesheet(content);
  {
    let mut state = lock_cache();
    if state.touch(&hash).is_some() {
      return hash;
    }
  }
  let sheet = Arc::new(parse_sheet_for_cache(content));
  let mut state = lock_cache();
  state.insert_with_limits(hash.clone(), sheet, MAX_ENTRIES, MAX_BYTES, MAX_SINGLE_SHEET_BYTES);
  hash
}

/// Returns true if a stylesheet with the given content hash is currently cached.
pub fn has_stylesheet(hash: &str) -> bool {
  if hash.is_empty() {
    return false;
  }
  let state = lock_cache();
  state.entries.contains_key(hash)
}

/// Clears all entries from the process-wide parsed stylesheet cache.
pub fn clear_stylesheet_cache() {
  let mut state = lock_cache();
  state.entries.clear();
  state.total_bytes = 0;
}

pub(crate) fn get_parsed(hash: &str) -> Option<Arc<ParsedSheet>> {
  if hash.is_empty() {
    return None;
  }
  let mut state = lock_cache();
  state.touch(hash)
}

pub(crate) fn get_raw_bytes(hash: &str) -> Option<usize> {
  if hash.is_empty() {
    return None;
  }
  let state = lock_cache();
  state.entries.get(hash).map(|entry| entry.sheet.raw_bytes)
}

/// Looks up a stylesheet by `provided_hash` (or computed hash of `content`), parsing lock-free on
/// miss and auto-populating the LRU cache.
pub(crate) fn get_or_parse(provided_hash: Option<&str>, content: &str) -> Arc<ParsedSheet> {
  let hash = provided_hash
    .filter(|h| !h.is_empty())
    .map(str::to_string)
    .unwrap_or_else(|| hash_stylesheet(content));
  if let Some(hit) = get_parsed(&hash) {
    return hit;
  }
  let sheet = Arc::new(parse_sheet_for_cache(content));
  let mut state = lock_cache();
  state.insert_with_limits(
    hash,
    Arc::clone(&sheet),
    MAX_ENTRIES,
    MAX_BYTES,
    MAX_SINGLE_SHEET_BYTES,
  );
  sheet
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn lru_evicts_least_recently_used_by_entry_count_and_bytes() {
    let mut state = LruState::default();
    let s1 = Arc::new(parse_sheet_for_cache(".a { color: #111; }"));
    let s2 = Arc::new(parse_sheet_for_cache(".b { color: #222; }"));
    let s3 = Arc::new(parse_sheet_for_cache(".c { color: #333; }"));

    state.insert_with_limits("h1".to_string(), Arc::clone(&s1), 2, MAX_BYTES, MAX_SINGLE_SHEET_BYTES);
    state.insert_with_limits("h2".to_string(), Arc::clone(&s2), 2, MAX_BYTES, MAX_SINGLE_SHEET_BYTES);
    // Touch h1 so h2 becomes LRU
    assert!(state.touch("h1").is_some());
    state.insert_with_limits("h3".to_string(), Arc::clone(&s3), 2, MAX_BYTES, MAX_SINGLE_SHEET_BYTES);

    assert!(state.entries.contains_key("h1"));
    assert!(!state.entries.contains_key("h2"));
    assert!(state.entries.contains_key("h3"));

    // Byte-limit eviction: limit to ~1 entry's size
    let limit = s1.approx_heap_bytes;
    let s4 = Arc::new(parse_sheet_for_cache(".d { color: #444; }"));
    state.insert_with_limits("h4".to_string(), s4, 16, limit, MAX_SINGLE_SHEET_BYTES);
    assert_eq!(state.entries.len(), 1);
    assert!(state.entries.contains_key("h4"));
  }

  #[test]
  fn register_has_and_clear_work_end_to_end() {
    clear_stylesheet_cache();
    let css = ".btn { color: #fff; background: #111; }";
    let hash = register_stylesheet(css);
    assert!(hash.starts_with(&format!("{}:", css.len())));
    assert!(has_stylesheet(&hash));
    assert_eq!(get_raw_bytes(&hash), Some(css.len()));
    assert!(get_parsed(&hash).is_some());
    // Re-registering returns the exact same hash
    assert_eq!(register_stylesheet(css), hash);

    clear_stylesheet_cache();
    assert!(!has_stylesheet(&hash));
    assert!(get_parsed(&hash).is_none());
  }
}
