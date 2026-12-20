//! PROTOTYPE — throwaway, lives on branch `prototype/radar-ui`. NOT production code.
//!
//! The "kitty" look: the scope is real images sent with the kitty graphics protocol (herdr forwards
//! them to the outer terminal), placed under the text layer (negative z) so Spec names and Task
//! labels stay terminal text on top.
//!
//! herdr re-uploads an image to the outer terminal by deleting it first, so an image whose pixels
//! change every frame blinks. Nothing here is re-uploaded per frame:
//!   BASE     disc, stage-tinted rings, Spec spokes, rim ticks (z=-3); uploaded when the size changes
//!   SWEEP+k  FRAMES pre-rendered sweep positions (z=-2), uploaded with the base; animating is only
//!            moving one placement from frame to frame
//!   DOTS     the Task dots (z=-1); uploaded when a Task moves, changes stage or the selection
//!            changes, alternating two ids so the old dots stay up until the new ones land
//! Images are zlib-compressed RGBA (`f=32,o=z`) scaled by the terminal onto the disc cells (`c=`, `r=`).

use std::collections::hash_map::DefaultHasher;
use std::f32::consts::{PI, TAU};
use std::hash::{Hash, Hasher};
use std::io::{self, Write};

use flate2::{write::ZlibEncoder, Compression};
use ratatui::layout::Rect;

use crate::scope::{mix, Rgb};
use crate::theme::{xterm, STAGES};

const BASE: u32 = 7101;
const DOTS: [u32; 2] = [7102, 7103];
const SWEEP: u32 = 7200;
const FRAMES: u32 = 60;
/// Pixels per cell width; the terminal scales each image to the real cell size.
const BASE_CELL: f32 = 16.0;
const SWEEP_CELL: f32 = 6.0;
const DOTS_CELL: f32 = 16.0;
const TRAIL: f32 = 1.5;

#[derive(Hash)]
pub struct Dot {
    pub col: u16,
    pub row: u16,
    pub rgb: Rgb,
    pub blocked: bool,
    pub selected: bool,
}

/// What `scope2` wants on screen this frame, in the same units as `scope::Cache`:
/// x in cell widths, y in half rows, both measured from the disc's top left.
pub struct Request {
    pub disc: Rect,
    pub cx: f32,
    pub cy: f32,
    pub rmax: f32,
    pub sectors: usize,
    /// Sweep angle in radians, maths convention, turning clockwise.
    pub sweep: f32,
    pub dots: Vec<Dot>,
}

#[derive(Default)]
pub struct Kitty {
    /// Set by the frame being drawn; `flush` consumes it.
    pub req: Option<Request>,
    geometry: Option<(Rect, usize, u32, u32)>,
    sweep_shown: Option<u32>,
    dots: Option<(u64, usize)>,
    /// Bytes of image data written by the last flush, for measuring.
    pub last_bytes: usize,
}

fn cell_px() -> (f32, f32) {
    match ratatui::crossterm::terminal::window_size() {
        Ok(s) if s.width > 0 && s.height > 0 && s.columns > 0 && s.rows > 0 => {
            (s.width as f32 / s.columns as f32, s.height as f32 / s.rows as f32)
        }
        _ => (10.0, 20.0),
    }
}

/// Image size for `disc` with cells `cell` pixels wide, keeping the terminal's cell aspect.
fn dims(disc: Rect, (cw, ch): (f32, f32), cell: f32) -> (usize, usize, f32, f32) {
    let (pw, ph) = (cell, cell * ch / cw);
    ((disc.width as f32 * pw).round() as usize, (disc.height as f32 * ph).round() as usize, pw, ph)
}

fn delete(out: &mut impl Write, id: u32) -> io::Result<()> {
    write!(out, "\x1b_Ga=d,d=I,i={id},q=2\x1b\\")
}

fn place(out: &mut impl Write, id: u32, z: i32, disc: Rect) -> io::Result<()> {
    write!(
        out,
        "\x1b7\x1b[{};{}H\x1b_Ga=p,i={id},p=1,c={},r={},z={z},C=1,q=2\x1b\\\x1b8",
        disc.y + 1,
        disc.x + 1,
        disc.width,
        disc.height
    )
}

impl Kitty {
    fn clear_all(&mut self, out: &mut impl Write) -> io::Result<()> {
        delete(out, BASE)?;
        for id in DOTS {
            delete(out, id)?;
        }
        for k in 0..FRAMES {
            delete(out, SWEEP + k)?;
        }
        self.geometry = None;
        self.sweep_shown = None;
        self.dots = None;
        Ok(())
    }

    pub fn flush(&mut self, out: &mut impl Write) -> io::Result<()> {
        self.last_bytes = 0;
        let Some(req) = self.req.take() else {
            if self.geometry.is_some() {
                self.clear_all(out)?;
                out.flush()?;
            }
            return Ok(());
        };
        let cell = cell_px();
        let key = (req.disc, req.sectors, cell.0.to_bits(), cell.1.to_bits());
        let mut wrote = false;
        if self.geometry != Some(key) {
            if self.geometry.is_some() {
                self.clear_all(out)?;
            }
            let (w, h, pw, ph) = dims(req.disc, cell, BASE_CELL);
            self.last_bytes += send(out, BASE, Some(-3), req.disc, w, h, &base(&req, w, h, pw, ph))?;
            let (w, h, pw, ph) = dims(req.disc, cell, SWEEP_CELL);
            for k in 0..FRAMES {
                let angle = PI / 2.0 - TAU * k as f32 / FRAMES as f32;
                self.last_bytes += send(out, SWEEP + k, None, req.disc, w, h, &sweep(&req, angle, w, h, pw, ph))?;
            }
            self.geometry = Some(key);
            wrote = true;
        }
        let turn = ((PI / 2.0 - req.sweep) / TAU).rem_euclid(1.0);
        let frame = SWEEP + (turn * FRAMES as f32).round() as u32 % FRAMES;
        if self.sweep_shown != Some(frame) {
            if let Some(old) = self.sweep_shown {
                write!(out, "\x1b_Ga=d,d=i,i={old},q=2\x1b\\")?;
            }
            place(out, frame, -2, req.disc)?;
            self.sweep_shown = Some(frame);
            wrote = true;
        }
        let mut hasher = DefaultHasher::new();
        req.dots.hash(&mut hasher);
        key.hash(&mut hasher);
        let sig = hasher.finish();
        if self.dots.map(|(s, _)| s) != Some(sig) {
            let slot = self.dots.map_or(0, |(_, slot)| 1 - slot);
            let (w, h, pw, ph) = dims(req.disc, cell, DOTS_CELL);
            self.last_bytes += send(out, DOTS[slot], Some(-1), req.disc, w, h, &dots(&req, w, h, pw, ph))?;
            if self.dots.is_some() {
                delete(out, DOTS[1 - slot])?;
            }
            self.dots = Some((sig, slot));
            wrote = true;
        }
        if wrote {
            out.flush()?;
        }
        Ok(())
    }
}

/// Delete every image this process placed; called on exit.
pub fn clear(out: &mut impl Write) {
    let _ = Kitty::default().clear_all(out);
    let _ = out.flush();
}

fn b64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    s
}

/// Transmit one RGBA image; with `z` also place it over `disc` (`a=T`), else only store it (`a=t`).
/// The cursor is left where it was.
fn send(out: &mut impl Write, id: u32, z: Option<i32>, disc: Rect, w: usize, h: usize, rgba: &[u8]) -> io::Result<usize> {
    let mut enc = ZlibEncoder::new(Vec::with_capacity(rgba.len() / 16), Compression::fast());
    enc.write_all(rgba)?;
    let data = b64(&enc.finish()?);
    let action = match z {
        Some(z) => format!("a=T,p=1,c={},r={},z={z},C=1", disc.width, disc.height),
        None => "a=t".to_string(),
    };
    write!(out, "\x1b7\x1b[{};{}H", disc.y + 1, disc.x + 1)?;
    let n = data.len().div_ceil(4096);
    for (k, chunk) in data.as_bytes().chunks(4096).enumerate() {
        let more = u8::from(k + 1 < n);
        if k == 0 {
            write!(out, "\x1b_G{action},f=32,o=z,s={w},v={h},i={id},q=2,m={more};")?;
        } else {
            write!(out, "\x1b_Gm={more};")?;
        }
        out.write_all(chunk)?;
        out.write_all(b"\x1b\\")?;
    }
    write!(out, "\x1b8")?;
    Ok(data.len())
}

// ---------- painting ----------

/// Straight-alpha "over" into an RGBA pixel.
fn over(px: &mut [u8], c: Rgb, a: f32) {
    if a <= 0.0 {
        return;
    }
    let a = a.min(1.0);
    let da = px[3] as f32 / 255.0;
    let oa = a + da * (1.0 - a);
    let blend = |s: u8, d: u8| ((s as f32 * a + d as f32 * da * (1.0 - a)) / oa).round() as u8;
    px[0] = blend(c.0, px[0]);
    px[1] = blend(c.1, px[1]);
    px[2] = blend(c.2, px[2]);
    px[3] = (oa * 255.0).round() as u8;
}

/// 1 inside a line of half width `half` px, fading over one pixel.
fn stroke(d_px: f32, half: f32) -> f32 {
    (half + 0.5 - d_px).clamp(0.0, 1.0)
}

/// Pixel (px, py) to scope units relative to the centre; `unit` is one pixel in those units.
struct Geo {
    pw: f32,
    ph: f32,
    cx: f32,
    cy: f32,
    unit: f32,
}

impl Geo {
    fn new(req: &Request, pw: f32, ph: f32) -> Self {
        Geo { pw, ph, cx: req.cx, cy: req.cy, unit: 1.0 / pw }
    }
    fn at(&self, px: usize, py: usize) -> (f32, f32) {
        ((px as f32 + 0.5) / self.pw - self.cx, self.cy - 2.0 * (py as f32 + 0.5) / self.ph)
    }
}

fn base(req: &Request, w: usize, h: usize, pw: f32, ph: f32) -> Vec<u8> {
    let g = Geo::new(req, pw, ph);
    let mut buf = vec![0u8; w * h * 4];
    let (rmax, step) = (req.rmax, req.rmax / 5.0);
    let rim = rmax / g.unit;
    let rings: Vec<Rgb> = (1..=5).map(|k| mix(xterm(240), xterm(STAGES[5 - k].2), 0.7)).collect();
    let (green, spoke, tick) = (xterm(84), (44, 86, 66), (70, 140, 104));
    let bounds: Vec<(f32, f32)> = (0..req.sectors)
        .map(|s| {
            let b = TAU * s as f32 / req.sectors as f32;
            (b.sin(), b.cos())
        })
        .collect();
    for py in 0..h {
        for px in 0..w {
            let (x, y) = g.at(px, py);
            let r = (x * x + y * y).sqrt();
            let rp = r / g.unit;
            let o = &mut buf[(py * w + px) * 4..][..4];
            if rp > rim + 0.5 {
                // Phosphor bloom just outside the rim.
                over(o, green, (1.0 - (rp - rim) / 10.0).max(0.0).powi(2) * 0.22);
                continue;
            }
            let k = ((r / step).ceil() as usize).clamp(1, 5);
            let fill = mix((20, 44, 34), (9, 20, 17), r / rmax);
            let mut c = mix(fill, xterm(STAGES[5 - k].2), 0.04);
            for (i, ring) in rings.iter().enumerate() {
                let half = if i == 4 { 1.1 } else { 0.55 };
                let a = stroke((r - (i + 1) as f32 * step).abs() / g.unit, half);
                c = mix(c, if i == 4 { mix(*ring, green, 0.4) } else { *ring }, a * 0.85);
            }
            if r > step * 0.6 {
                for &(sb, cb) in &bounds {
                    if x * sb + y * cb > 0.0 {
                        c = mix(c, spoke, stroke((x * cb - y * sb).abs() / g.unit, 0.45) * 0.9);
                    }
                }
            }
            // Rim ticks: every 5 degrees, longer every 30.
            let t = x.atan2(y).rem_euclid(TAU) / (TAU / 72.0);
            let arc = (t - t.round()).abs() * (TAU / 72.0) * rp;
            let len = if (t.round() as i32).rem_euclid(6) == 0 { 10.0 } else { 4.0 };
            if rim - rp < len {
                c = mix(c, tick, stroke(arc, 0.5) * 0.9);
            }
            c = mix(c, green, stroke(rp, 1.6));
            over(o, c, (rim + 0.5 - rp).clamp(0.0, 1.0));
        }
    }
    buf
}

/// The arm at `angle` with its fading trail; transparent everywhere else.
fn sweep(req: &Request, angle: f32, w: usize, h: usize, pw: f32, ph: f32) -> Vec<u8> {
    let g = Geo::new(req, pw, ph);
    let mut buf = vec![0u8; w * h * 4];
    let rim = req.rmax / g.unit;
    let (sx, sy) = (angle.cos(), angle.sin());
    let (green, bright) = ((60, 255, 140), (200, 255, 220));
    for py in 0..h {
        for px in 0..w {
            let (x, y) = g.at(px, py);
            let rp = (x * x + y * y).sqrt() / g.unit;
            if rp > rim {
                continue;
            }
            let o = &mut buf[(py * w + px) * 4..][..4];
            let edge = (rim - rp).clamp(0.0, 1.0);
            let off = (y.atan2(x) - angle).rem_euclid(TAU);
            if off < TRAIL {
                let t = 1.0 - off / TRAIL;
                over(o, green, t * t * t * 0.16 * (0.35 + 0.65 * rp / rim) * edge);
            }
            if x * sx + y * sy > 0.0 {
                let perp = (x * sy - y * sx).abs() / g.unit;
                over(o, green, (1.0 - perp / 3.0).max(0.0).powi(2) * 0.2 * edge);
                over(o, bright, stroke(perp, 0.35) * 0.6 * edge);
            }
        }
    }
    buf
}

fn dots(req: &Request, w: usize, h: usize, pw: f32, ph: f32) -> Vec<u8> {
    let mut buf = vec![0u8; w * h * 4];
    let mut dots: Vec<&Dot> = req.dots.iter().collect();
    dots.sort_by_key(|d| d.selected);
    for d in dots {
        let (pcx, pcy) = ((d.col as f32 + 0.5) * pw, (d.row as f32 + 0.5) * ph);
        let rd = 0.3 * ph;
        let reach = rd * 3.2;
        let (x0, x1) = ((pcx - reach).max(0.0) as usize, ((pcx + reach) as usize).min(w.saturating_sub(1)));
        let (y0, y1) = ((pcy - reach).max(0.0) as usize, ((pcy + reach) as usize).min(h.saturating_sub(1)));
        let core = mix(d.rgb, (255, 255, 255), 0.35);
        for py in y0..=y1 {
            for px in x0..=x1 {
                let dist = ((px as f32 + 0.5 - pcx).powi(2) + (py as f32 + 0.5 - pcy).powi(2)).sqrt();
                let o = &mut buf[(py * w + px) * 4..][..4];
                over(o, d.rgb, (1.0 - dist / reach).max(0.0).powi(2) * 0.5);
                over(o, d.rgb, stroke(dist, rd));
                over(o, core, stroke(dist, rd * 0.55) * 0.8);
                if d.blocked {
                    over(o, d.rgb, stroke((dist - rd * 1.7).abs(), 0.7) * 0.8);
                }
                if d.selected {
                    over(o, (240, 240, 240), stroke((dist - rd * 2.3).abs(), 0.8) * 0.95);
                }
            }
        }
    }
    buf
}
