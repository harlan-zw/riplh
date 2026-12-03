//! Zero-dependency binary header sniffer for PNG, JPEG, GIF, WebP, AVIF, and SVG.
//! Extracts natural (width, height) and format from the first few kilobytes (Range: bytes=0-4096).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageFormat {
  Png,
  Jpeg,
  Gif,
  Webp,
  Avif,
  Svg,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageMeta {
  pub width: u32,
  pub height: u32,
  pub format: ImageFormat,
}

pub fn sniff_image_header(bytes: &[u8]) -> Option<ImageMeta> {
  if bytes.len() < 12 {
    return None;
  }
  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR at bytes 16..24
  if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if w > 0 && h > 0 {
      return Some(ImageMeta { width: w, height: h, format: ImageFormat::Png });
    }
  }

  // 2. GIF: GIF87a / GIF89a, width/height LE u16 at bytes 6..10
  if bytes.len() >= 10 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
    let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
    let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
    if w > 0 && h > 0 {
      return Some(ImageMeta { width: w, height: h, format: ImageFormat::Gif });
    }
  }

  // 3. WebP: RIFF....WEBP (VP8, VP8L, VP8X)
  if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
    let chunk = &bytes[12..16];
    if chunk == b"VP8X" {
      let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
      let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
      return Some(ImageMeta { width: w, height: h, format: ImageFormat::Webp });
    } else if chunk == b"VP8 " && bytes[23..26] == [0x9d, 0x01, 0x2a] {
      let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff) as u32;
      let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff) as u32;
      return Some(ImageMeta { width: w, height: h, format: ImageFormat::Webp });
    } else if chunk == b"VP8L" && bytes[20] == 0x2f {
      let b0 = bytes[21] as u32;
      let b1 = bytes[22] as u32;
      let b2 = bytes[23] as u32;
      let b3 = bytes[24] as u32;
      let w = 1 + (b0 | ((b1 & 0x3f) << 8));
      let h = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      return Some(ImageMeta { width: w, height: h, format: ImageFormat::Webp });
    }
  }

  // 4. JPEG: FF D8 -> scan APP1 EXIF orientation + SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
  if bytes[0] == 0xff && bytes[1] == 0xd8 {
    let mut i = 2usize;
    let mut swap_wh = false;
    while i + 9 < bytes.len() {
      if bytes[i] != 0xff {
        i += 1;
        continue;
      }
      while i < bytes.len() && bytes[i] == 0xff {
        i += 1;
      }
      if i >= bytes.len() {
        break;
      }
      let marker = bytes[i];
      i += 1;
      if marker == 0xd9 || marker == 0xda {
        break;
      }
      if i + 2 > bytes.len() {
        break;
      }
      let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
      // APP1 EXIF Orientation (tag 0x0112): values 5..=8 swap width and height
      if marker == 0xe1 && seg_len >= 16 && i + 14 <= bytes.len() && &bytes[i + 2..i + 8] == b"Exif\0\0" {
        let tiff = i + 8;
        let seg_end = (i + seg_len).min(bytes.len());
        if tiff + 8 <= seg_end {
          let le = &bytes[tiff..tiff + 2] == b"II";
          let be = &bytes[tiff..tiff + 2] == b"MM";
          if le || be {
            let r16 = |off: usize| -> u16 {
              if le { u16::from_le_bytes([bytes[off], bytes[off + 1]]) } else { u16::from_be_bytes([bytes[off], bytes[off + 1]]) }
            };
            let r32 = |off: usize| -> u32 {
              if le {
                u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
              } else {
                u32::from_be_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
              }
            };
            let ifd0_rel = r32(tiff + 4) as usize;
            let ifd0 = tiff.saturating_add(ifd0_rel);
            if ifd0 + 2 <= seg_end {
              let count = r16(ifd0) as usize;
              for e in 0..count.min(64) {
                let ent = ifd0 + 2 + e * 12;
                if ent + 12 > seg_end {
                  break;
                }
                if r16(ent) == 0x0112 {
                  let orient = r16(ent + 8);
                  if matches!(orient, 5..=8) {
                    swap_wh = true;
                  }
                  break;
                }
              }
            }
          }
        }
      }
      if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
        if i + 7 < bytes.len() {
          let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
          let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
          if w > 0 && h > 0 {
            return Some(if swap_wh {
              ImageMeta { width: h, height: w, format: ImageFormat::Jpeg }
            } else {
              ImageMeta { width: w, height: h, format: ImageFormat::Jpeg }
            });
          }
        }
        break;
      }
      if seg_len < 2 {
        break;
      }
      i += seg_len;
    }
  }

  // 5. AVIF / HEIF: ISO BMFF `ftyp` with `avif`/`avis` + scan all `ispe` boxes (largest primary) + `irot`
  if bytes.len() >= 16 && &bytes[4..8] == b"ftyp" {
    let ftyp_end = (u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize)
      .clamp(16, bytes.len());
    let is_avif = bytes[8..ftyp_end]
      .windows(4)
      .any(|w| w == b"avif" || w == b"avis");
    if is_avif {
      let mut best: Option<(u32, u32)> = None;
      let mut swap_wh = false;
      for pos in 4..bytes.len().saturating_sub(4) {
        if pos + 16 <= bytes.len()
          && &bytes[pos..pos + 4] == b"ispe"
          && bytes[pos - 4..pos] == [0, 0, 0, 20]
          && bytes[pos + 4..pos + 8] == [0, 0, 0, 0]
        {
          let w = u32::from_be_bytes([bytes[pos + 8], bytes[pos + 9], bytes[pos + 10], bytes[pos + 11]]);
          let h = u32::from_be_bytes([bytes[pos + 12], bytes[pos + 13], bytes[pos + 14], bytes[pos + 15]]);
          if w > 0 && h > 0 && w < 30_000 && h < 30_000 {
            let area = (w as u64) * (h as u64);
            if best.is_none_or(|(bw, bh)| area > (bw as u64) * (bh as u64)) {
              best = Some((w, h));
            }
          }
        } else if pos + 5 <= bytes.len()
          && &bytes[pos..pos + 4] == b"irot"
          && bytes[pos - 4..pos] == [0, 0, 0, 9]
          && (bytes[pos + 4] & 0x03) % 2 == 1 {
            swap_wh = true;
          }
      }
      if let Some((w, h)) = best {
        return Some(if swap_wh {
          ImageMeta { width: h, height: w, format: ImageFormat::Avif }
        } else {
          ImageMeta { width: w, height: h, format: ImageFormat::Avif }
        });
      }
    }
  }

  // 6. SVG text header
  if let Ok(text) = std::str::from_utf8(&bytes[..bytes.len().min(512)]) {
    let lower = text.to_ascii_lowercase();
    if lower.contains("<svg") {
      if let Some(vb_idx) = lower.find("viewbox=") {
        let rest = &text[vb_idx + 8..];
        let trimmed = rest.trim_start_matches(['"', '\'', ' ']);
        let nums: Vec<f64> = trimmed
          .split(|c: char| c == '"' || c == '\'' || c == ',' || c.is_ascii_whitespace())
          .filter(|s| !s.is_empty())
          .take(4)
          .filter_map(|s| s.parse::<f64>().ok())
          .collect();
        if nums.len() == 4 && nums[2] > 0.0 && nums[3] > 0.0 {
          return Some(ImageMeta {
            width: nums[2].round() as u32,
            height: nums[3].round() as u32,
            format: ImageFormat::Svg,
          });
        }
      }
      return Some(ImageMeta { width: 0, height: 0, format: ImageFormat::Svg });
    }
  }

  None
}

/// Minimal zero-dep standard base64 decoder for `headerBytesB64` input.
pub fn decode_base64(input: &str) -> Vec<u8> {
  let mut out = Vec::with_capacity(input.len() * 3 / 4);
  let mut buf = 0u32;
  let mut bits = 0u8;
  for b in input.bytes() {
    let val = match b {
      b'A'..=b'Z' => b - b'A',
      b'a'..=b'z' => b - b'a' + 26,
      b'0'..=b'9' => b - b'0' + 52,
      b'+' | b'-' => 62,
      b'/' | b'_' => 63,
      _ => continue,
    };
    buf = (buf << 6) | (val as u32);
    bits += 6;
    if bits >= 8 {
      bits -= 8;
      out.push((buf >> bits) as u8);
    }
  }
  out
}
