//! The wire contract with the Node controller: snapshots in, events out.

use serde::{Deserialize, Serialize};

/// One frame of state sent by the controller on fd 3, one JSON object per line.
#[derive(Deserialize, Default, Clone, Debug)]
pub struct Snapshot {
    #[serde(default)]
    pub preview: bool,
    #[serde(default)]
    pub status: String,
    /// A leading `!` marks an error.
    #[serde(default)]
    pub message: String,
    /// Only sent to seed or correct the selection.
    #[serde(default)]
    pub selected: Option<String>,
    #[serde(default)]
    pub points: Vec<Point>,
    /// PROTOTYPE: poll interval, so the sweep turns once per poll.
    #[serde(default, rename = "pollSecs")]
    pub poll_secs: u32,
}

#[derive(Deserialize, Default, Clone, Debug)]
pub struct Point {
    pub key: String,
    /// Lifecycle stage, 5 (waiting) down to 1 (merged).
    #[serde(default)]
    pub ring: u8,
    /// Clockwise from the top, radians.
    #[serde(default)]
    pub angle: f64,
    #[serde(default)]
    pub blocked: bool,
    #[serde(default)]
    pub phase: String,
    #[serde(default)]
    pub held: bool,
    pub title: Option<String>,
    pub step: Option<Step>,
    #[serde(default, rename = "loop")]
    pub loops: u32,
    pub limit: Option<u32>,
    #[serde(rename = "prUrl")]
    pub pr_url: Option<String>,
    #[serde(default)]
    pub deps: Vec<String>,
    pub branch: Option<String>,
    pub block: Option<Block>,
}

#[derive(Deserialize, Default, Clone, Debug)]
pub struct Step {
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub role: String,
    pub attempt: Option<u32>,
    #[serde(rename = "startedAt")]
    pub started_at: Option<String>,
}

#[derive(Deserialize, Default, Clone, Debug)]
pub struct Block {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub summary: String,
}

/// Events sent to the controller on fd 4.
#[derive(Serialize, Debug, PartialEq, Eq, Clone)]
#[serde(rename_all = "lowercase")]
pub enum Event {
    Select(String),
    Focus(String),
    Quit(bool),
}

fn clean(s: &mut String) {
    if s.chars().any(char::is_control) {
        s.retain(|c| !c.is_control());
    }
}

fn clean_opt(s: &mut Option<String>) {
    if let Some(s) = s {
        clean(s);
    }
}

impl Snapshot {
    /// Strip control characters from every string so Task data cannot drive the terminal.
    pub fn sanitize(&mut self) {
        clean(&mut self.status);
        clean(&mut self.message);
        clean_opt(&mut self.selected);
        for p in &mut self.points {
            p.ring = p.ring.clamp(1, 5);
            if !p.angle.is_finite() {
                p.angle = 0.0;
            }
            clean(&mut p.key);
            clean(&mut p.phase);
            clean_opt(&mut p.title);
            clean_opt(&mut p.pr_url);
            clean_opt(&mut p.branch);
            p.deps.iter_mut().for_each(clean);
            if let Some(step) = &mut p.step {
                clean(&mut step.agent);
                clean(&mut step.role);
                clean_opt(&mut step.started_at);
            }
            if let Some(block) = &mut p.block {
                clean(&mut block.kind);
                clean(&mut block.summary);
            }
        }
    }
}

/// Parse `YYYY-MM-DDTHH:MM:SS[.fff](Z|±HH:MM)` into epoch milliseconds.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    if s.len() < 19 || s.as_bytes()[10] != b'T' {
        return None;
    }
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, sec) = (num(11..13)?, num(14..16)?, num(17..19)?);
    // days from civil (Howard Hinnant)
    let y = if mo <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (mo + if mo > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let mut rest = &s[19..];
    let mut ms = 0;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits: String = frac.chars().take_while(char::is_ascii_digit).collect();
        ms = format!("{digits:0<3}")[..3].parse::<i64>().ok()?;
        rest = &frac[digits.len()..];
    }
    let offset = match rest {
        "" | "Z" => 0,
        _ => {
            let sign = if rest.starts_with('-') { -1 } else { 1 };
            let (oh, om) = (
                rest.get(1..3)?.parse::<i64>().ok()?,
                rest.get(4..6)?.parse::<i64>().ok()?,
            );
            sign * (oh * 60 + om)
        }
    };
    Some(((days * 24 + h) * 60 + mi - offset) * 60_000 + sec * 1000 + ms)
}

/// `3m12s`, `1h05m`.
pub fn format_elapsed(ms: i64) -> String {
    let s = (ms / 1000).max(0);
    if s >= 3600 {
        format!("{}h{:02}m", s / 3600, s % 3600 / 60)
    } else {
        format!("{}m{:02}s", s / 60, s % 60)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_iso_timestamps() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_iso_ms("2026-12-19T03:04:05.250Z"),
            Some(1_797_649_445_250)
        );
        assert_eq!(
            parse_iso_ms("2026-12-19T10:04:05+07:00"),
            Some(1_797_649_445_000)
        );
        assert_eq!(parse_iso_ms("soon"), None);
    }

    #[test]
    fn sanitizes_control_characters() {
        let mut s: Snapshot = serde_json::from_str(
            r#"{"message":"a\u001b]0;x\u0007b","points":[{"key":"k\u001b[2J/1","ring":9,"phase":"x"}]}"#,
        )
        .unwrap();
        s.sanitize();
        assert_eq!(s.message, "a]0;xb");
        assert_eq!(s.points[0].key, "k[2J/1");
        assert_eq!(s.points[0].ring, 5);
    }
}
