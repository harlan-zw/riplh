//! Compile-time exhaustive Lighthouse 13.5.0 rule registry.
//!
//! Every single audit in `lh_schema::LighthouseAuditId` (all 162 rules) MUST be mapped here
//! with NO wildcard `_ =>` arm. Upgrading Lighthouse and running `sync-lighthouse-schema.mjs`
//! causes a compile error until every new audit is either implemented or explicitly opted out.

use std::collections::BTreeMap;

use serde::Serialize;

use crate::audits::AuditResult;
use crate::lh_schema::{ALL_AUDITS, LighthouseAuditId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OptOutReason {
  /// Lighthouse itself marks this audit as manual (not automated even in Chrome).
  ManualAudit,
  /// Requires live V8 JS execution trace or console/runtime hooks.
  RequiresJsRuntime,
  /// Requires Blink layout engine geometry or compositor frames.
  RequiresLayoutEngine,
  /// Requires visual filmstrip / screenshot capture.
  RequiresVisualCapture,
  /// Requires Chromium CDP network trace, cookies, or bfcache navigation.
  RequiresBrowserNetwork,
  /// Requires live user interaction events (e.g. INP).
  RequiresUserInteraction,
  /// SSR-feasible audit not yet implemented in this prototype (explicit backlog).
  NotYetImplemented,
}

impl OptOutReason {
  pub const fn as_str(self) -> &'static str {
    match self {
      Self::ManualAudit => "manualAudit",
      Self::RequiresJsRuntime => "requiresJsRuntime",
      Self::RequiresLayoutEngine => "requiresLayoutEngine",
      Self::RequiresVisualCapture => "requiresVisualCapture",
      Self::RequiresBrowserNetwork => "requiresBrowserNetwork",
      Self::RequiresUserInteraction => "requiresUserInteraction",
      Self::NotYetImplemented => "notYetImplemented",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuditMode {
  /// High-fidelity SSR/HTTP/CSS parity.
  HighFidelity,
  /// Emulated via micro-emulation (taffy layout, oxc AST, 24B image sniff, or Lantern graph).
  EmulatedTradeoff,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuditDisposition {
  Implemented {
    mode: AuditMode,
  },
  OptedOut {
    reason: OptOutReason,
    note: &'static str,
  },
}

/// Exhaustive compile-time mapping of all 162 Lighthouse 13.5.0 audits.
/// NEVER add a `_ =>` arm here!
pub const fn disposition(id: LighthouseAuditId) -> AuditDisposition {
  use AuditDisposition::{Implemented, OptedOut};
  use AuditMode::{EmulatedTradeoff, HighFidelity};
  use LighthouseAuditId::*;
  use OptOutReason::*;

  match id {
    // ── SEO (10/10 weighted implemented + 1 manual) ──
    IsCrawlable | DocumentTitle | MetaDescription | HttpStatusCode | LinkText
    | CrawlableAnchors | RobotsTxt | ImageAlt | Hreflang | Canonical => {
      Implemented { mode: HighFidelity }
    }
    StructuredData => OptedOut {
      reason: ManualAudit,
      note: "Lighthouse marks structured-data as a manual audit.",
    },

    // ── Accessibility: Weighted HTML + ARIA + CSS + Layout (58/58 mapped!) ──
    Accesskeys | AriaAllowedAttr | AriaCommandName | AriaConditionalAttr | AriaDeprecatedRole
    | AriaDialogName | AriaHiddenBody | AriaHiddenFocus | AriaInputFieldName | AriaMeterName
    | AriaProgressbarName | AriaProhibitedAttr | AriaRequiredAttr | AriaRequiredChildren
    | AriaRequiredParent | AriaRoles | AriaText | AriaToggleFieldName | AriaTooltipName
    | AriaTreeitemName | AriaValidAttr | AriaValidAttrValue | AutocompleteValid | ButtonName
    | Bypass | DefinitionList | Dlitem | DuplicateIdAria | FormFieldMultipleLabels | FrameTitle
    | HeadingOrder | HtmlHasLang | HtmlLangValid | HtmlXmlLangMismatch | InputButtonName
    | InputImageAlt | Label | LandmarkOneMain | LinkName | List | Listitem | MetaRefresh
    | MetaViewport | ObjectAlt | PresentationRoleConflict | SelectName | SkipLink | SvgImgAlt
    | Tabindex | TdHeadersAttr | ThHasDataCells | ValidLang | VideoCaption => {
      Implemented { mode: HighFidelity }
    }
    // Static CSS & Taffy 2D layout accessibility audits
    ColorContrast | LinkInTextBlock | TargetSize => Implemented {
      mode: EmulatedTradeoff,
    },
    // Unweighted A11y best-practice & AAA rules (all 8 implemented — zero A11y backlog!)
    AriaAllowedRole | TableDuplicateName | EmptyHeading | ImageRedundantAlt
    | IdenticalLinksSamePurpose | LabelContentNameMismatch | TableFakeCaption | TdHasHeader => {
      Implemented { mode: HighFidelity }
    }
    // 10 Lighthouse manual accessibility audits
    FocusableControls
    | InteractiveElementAffordance
    | LogicalTabOrder
    | VisualOrderFollowsDom
    | FocusTraps
    | ManagedFocus
    | UseLandmarks
    | OffscreenContentHidden
    | CustomControlsLabels
    | CustomControlsRoles => OptedOut {
      reason: ManualAudit,
      note: "Lighthouse marks this accessibility check as a manual audit.",
    },

    // ── Agentic Browsing (Lighthouse 13.5.0: 6/7 implemented, CLS browser-only) ──
    AgentAccessibilityTree | LlmsTxt | ArdSchema => Implemented { mode: HighFidelity },
    WebmcpFormCoverage | WebmcpRegisteredTools | WebmcpSchemaValidity => Implemented {
      mode: EmulatedTradeoff,
    },

    // ── Best Practices ──
    IsOnHttps | RedirectsHttp | Doctype | Charset | CspXss | HasHsts | OriginIsolation
    | ClickjackingMitigation | TrustedTypesXss => Implemented { mode: HighFidelity },
    ImageAspectRatio | ImageSizeResponsive | PastePreventingInputs | ValidSourceMaps
    | JsLibraries => Implemented {
      mode: EmulatedTradeoff,
    },
    Deprecations => OptedOut {
      reason: RequiresJsRuntime,
      note: "Requires Blink/V8 runtime deprecation InspectorIssues.",
    },
    ErrorsInConsole => OptedOut {
      reason: RequiresJsRuntime,
      note: "Requires live browser console and JS exception execution.",
    },
    GeolocationOnStart => OptedOut {
      reason: RequiresJsRuntime,
      note: "Requires Chromium runtime permission violation console event.",
    },
    NotificationOnStart => OptedOut {
      reason: RequiresJsRuntime,
      note: "Requires Chromium runtime permission violation console event.",
    },
    Baseline => OptedOut {
      reason: RequiresJsRuntime,
      note: "Requires Blink WebDX C++ UseCounter trace events.",
    },
    ThirdPartyCookies => OptedOut {
      reason: RequiresBrowserNetwork,
      note: "Requires CDP cookie phaseout issues across JS-initiated requests.",
    },
    InspectorIssues => OptedOut {
      reason: RequiresBrowserNetwork,
      note: "Requires Chromium CDP InspectorIssues (ad interventions, runtime CSP, cookies).",
    },

    // ── Performance ──
    // Core SSR Critical-Path Lab (Lantern + Taffy + 24B image sniff + HTTP + oxc + VLQ)
    FirstContentfulPaint | LargestContentfulPaint | ImageDeliveryInsight | ClsCulpritsInsight
    | LayoutShifts | UnusedCssRules | LegacyJavascriptInsight | DuplicatedJavascriptInsight
    | ThirdPartiesInsight | NetworkDependencyTreeInsight | LcpBreakdownInsight => Implemented {
      mode: EmulatedTradeoff,
    },
    ServerResponseTime | RenderBlockingInsight | UnsizedImages | FontDisplayInsight
    | DomSizeInsight | TotalByteWeight | LcpDiscoveryInsight | DocumentLatencyInsight
    | ViewportInsight | CacheInsight | UnminifiedCss | UnminifiedJavascript
    | ModernHttpInsight | Redirects | ResourceSummary | BfCache => {
      Implemented { mode: HighFidelity }
    }
    // Honestly opted-out browser-only Performance metrics & diagnostics
    TotalBlockingTime | BootupTime | MainthreadWorkBreakdown | LongTasks | MainThreadTasks
    | UserTimings | UnusedJavascript | ScriptTreemapData | Interactive | MaxPotentialFid
    | Diagnostics | Metrics => OptedOut {
      reason: RequiresJsRuntime,
      note: "Requires live V8 main-thread execution trace (pair with CrUX INP field data).",
    },
    CumulativeLayoutShift => OptedOut {
      reason: RequiresLayoutEngine,
      note: "Lab CLS requires full browser layout frames; see `cls-culprits-insight` for 2-pass SSR image shift floor or pair with CrUX CLS.",
    },
    ForcedReflowInsight => OptedOut {
      reason: RequiresLayoutEngine,
      note: "Requires live JS DOM read/write layout thrashing trace.",
    },
    SpeedIndex | ScreenshotThumbnails | FinalScreenshot | NonCompositedAnimations => OptedOut {
      reason: RequiresVisualCapture,
      note: "Requires compositor frame / filmstrip capture.",
    },
    InteractionToNextPaint | InpBreakdownInsight => OptedOut {
      reason: RequiresUserInteraction,
      note: "Requires real user interaction events (use CrUX field INP).",
    },
    NetworkRequests | NetworkRtt | NetworkServerLatency => OptedOut {
      reason: RequiresBrowserNetwork,
      note: "Requires Chromium CDP navigation and live network trace.",
    },
  }
}

/// Build an honest `notApplicable` or `manual` `AuditResult` for any opted-out audit.
pub fn opted_out_audit_result(id: LighthouseAuditId, reason: OptOutReason, note: &'static str) -> AuditResult {
  let id_str = id.as_str();
  match reason {
    OptOutReason::ManualAudit => AuditResult {
      id: id_str.to_string(),
      title: id_str.to_string(),
      description: note.to_string(),
      score: None,
      score_display_mode: "manual".to_string(),
      numeric_value: None,
      numeric_unit: None,
      display_value: None,
      explanation: Some(note.to_string()),
      details: None,
    },
    _ => AuditResult::not_applicable(id_str, id_str, note, Some(format!("[{}] {}", reason.as_str(), note))),
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryCoverage {
  pub schema_version: &'static str,
  pub total_audits: usize,
  pub implemented_high_fidelity: usize,
  pub implemented_emulated: usize,
  pub opted_out_total: usize,
  pub opted_out_by_reason: BTreeMap<String, usize>,
}

pub fn coverage_summary() -> RegistryCoverage {
  let mut hf = 0usize;
  let mut emu = 0usize;
  let mut out_tot = 0usize;
  let mut by_reason: BTreeMap<String, usize> = BTreeMap::new();

  for &id in ALL_AUDITS {
    match disposition(id) {
      AuditDisposition::Implemented {
        mode: AuditMode::HighFidelity,
      } => hf += 1,
      AuditDisposition::Implemented {
        mode: AuditMode::EmulatedTradeoff,
      } => emu += 1,
      AuditDisposition::OptedOut { reason, .. } => {
        out_tot += 1;
        *by_reason.entry(reason.as_str().to_string()).or_insert(0) += 1;
      }
    }
  }

  RegistryCoverage {
    schema_version: crate::lh_schema::LIGHTHOUSE_SCHEMA_VERSION,
    total_audits: ALL_AUDITS.len(),
    implemented_high_fidelity: hf,
    implemented_emulated: emu,
    opted_out_total: out_tot,
    opted_out_by_reason: by_reason,
  }
}
