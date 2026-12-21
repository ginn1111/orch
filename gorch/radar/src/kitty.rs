//! The kitty look: the scope is real images sent with the kitty graphics protocol (herdr forwards
//! them to the outer terminal), placed under the text layer (negative z) so Spec names and Task
//! labels stay terminal text on top.
//!
//! herdr re-uploads an image to the outer terminal by deleting it first, so an image whose pixels
//! change every frame blinks. Nothing here is re-uploaded per frame:
//!   BASE     disc, stage-tinted rings, Spec spokes, rim ticks (z=-4); uploaded when the size changes
//!   SWEEP+k  FRAMES pre-rendered trail positions (z=-3), uploaded with the base, each at 1/SUB of
//!            the trail's strength. SUB stacked placements split between the two frames either side
//!            of the arm cross-fade them, so the trail glides in SUB sub-steps per 3 degree frame
//!            and animating is only adding or removing a placement.
//!   ARM+k    three glow sprites (dim, mid, bright) uploaded once per cell size; the arm is ~60
//!            placements of them along the sweep line (z=-2), moved every frame at 60 FPS with
//!            sub-cell pixel offsets (`X=`, `Y=`), so the arm is graphics yet no image data is sent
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
pub(crate) const SWEEP: u32 = 7200;
const ARM: u32 = 7400;
/// Sprite diameter and spacing along the arm, in cell widths.
const ARM_DIAMETER: f32 = 1.3;
const ARM_SPACING: f32 = 0.55;
pub(crate) const FRAMES: u32 = 120;
/// Stacked trail placements: the cross-fade between two frames has SUB + 1 levels.
pub(crate) const SUB: u32 = 4;
/// Pixels per cell width; the terminal scales each image to the real cell size.
const BASE_CELL: f32 = 16.0;
const SWEEP_CELL: f32 = 4.0;
const DOTS_CELL: f32 = 16.0;
const TRAIL: f32 = 1.5;

#[derive(Hash)]
pub(crate) struct Dot {
    pub col: u16,
    pub row: u16,
    pub rgb: Rgb,
    pub blocked: bool,
    pub selected: bool,
}

/// What the frame being drawn wants on screen, in the same units as `scope::Cache`:
/// x in cell widths, y in half rows, both measured from the disc's top left.
pub(crate) struct Request {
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
pub(crate) struct Kitty {
    /// Set by the frame being drawn; `flush` consumes it.
    pub req: Option<Request>,
    geometry: Option<(Rect, usize, u32, u32)>,
    /// Trail images on screen with their placement counts; a count of 0 is an empty slot.
    sweep_shown: [(u32, u32); 2],
    dots: Option<(u64, usize)>,
    /// Cell size the arm sprites were drawn for, and how many placements each sprite has now.
    sprites: Option<(u32, u32)>,
    arm_counts: [u32; 3],
}

fn cell_px() -> (f32, f32) {
    match ratatui::crossterm::terminal::window_size() {
        Ok(s) if s.width > 0 && s.height > 0 && s.columns > 0 && s.rows > 0 => (
            s.width as f32 / s.columns as f32,
            s.height as f32 / s.rows as f32,
        ),
        _ => (10.0, 20.0),
    }
}

/// Image size for `disc` with cells `cell` pixels wide, keeping the terminal's cell aspect.
fn dims(disc: Rect, (cw, ch): (f32, f32), cell: f32) -> (usize, usize, f32, f32) {
    let (pw, ph) = (cell, cell * ch / cw);
    (
        (disc.width as f32 * pw).round() as usize,
        (disc.height as f32 * ph).round() as usize,
        pw,
        ph,
    )
}

fn delete(out: &mut impl Write, id: u32) -> io::Result<()> {
    write!(out, "\x1b_Ga=d,d=I,i={id},q=2\x1b\\")
}

fn place(out: &mut impl Write, id: u32, p: u32, z: i32, disc: Rect) -> io::Result<()> {
    write!(
        out,
        "\x1b7\x1b[{};{}H\x1b_Ga=p,i={id},p={p},c={},r={},z={z},C=1,q=2\x1b\\\x1b8",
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
        self.clear_arm(out)?;
        self.geometry = None;
        self.sweep_shown = [(0, 0); 2];
        self.dots = None;
        Ok(())
    }

    /// Move the trail placements to `want`: new placements go up before old ones come down, so the
    /// trail never dims in between.
    fn show_sweep(
        &mut self,
        out: &mut impl Write,
        want: [(u32, u32); 2],
        disc: Rect,
    ) -> io::Result<()> {
        let count = |list: &[(u32, u32); 2], id: u32| -> u32 {
            list.iter().filter(|e| e.0 == id).map(|e| e.1).sum()
        };
        for &(id, n) in &want {
            for p in count(&self.sweep_shown, id) + 1..=n {
                place(out, id, p, -3, disc)?;
            }
        }
        for &(id, n) in &self.sweep_shown {
            for p in count(&want, id) + 1..=n {
                write!(out, "\x1b_Ga=d,d=i,i={id},p={p},q=2\x1b\\")?;
            }
        }
        self.sweep_shown = want;
        Ok(())
    }

    fn clear_arm(&mut self, out: &mut impl Write) -> io::Result<()> {
        for k in 0..3 {
            delete(out, ARM + k)?;
        }
        self.sprites = None;
        self.arm_counts = [0; 3];
        Ok(())
    }

    /// Re-place every arm sprite along the sweep line. Placement `p` of sprite `k` is replaced in
    /// place; placements past this frame's count are deleted.
    fn place_arm(
        &mut self,
        out: &mut impl Write,
        req: &Request,
        (cw, ch): (f32, f32),
    ) -> io::Result<()> {
        let key = (cw.to_bits(), ch.to_bits());
        if self.sprites != Some(key) {
            self.clear_arm(out)?;
            let d = (ARM_DIAMETER * cw).round().max(4.0) as usize;
            for k in 0..3 {
                send(out, ARM + k, None, req.disc, d, d, &sprite(d, k))?;
            }
            self.sprites = Some(key);
        }
        let d = (ARM_DIAMETER * cw).round().max(4.0);
        let (sx, sy) = (req.sweep.cos(), req.sweep.sin());
        let mut counts = [0u32; 3];
        write!(out, "\x1b7")?;
        let mut t = 1.2;
        while t <= req.rmax - 0.4 {
            // Centre in pixels from the disc's top left; scope units are cell widths and half rows.
            let px = (req.cx + t * sx) * cw - d / 2.0;
            let py = (req.cy - t * sy) * ch / 2.0 - d / 2.0;
            t += ARM_SPACING;
            if px < 0.0 || py < 0.0 {
                continue;
            }
            let (col, row) = ((px / cw) as u16, (py / ch) as u16);
            if col >= req.disc.width || row >= req.disc.height {
                continue;
            }
            let (ox, oy) = ((px - col as f32 * cw) as u32, (py - row as f32 * ch) as u32);
            let k = (((t - ARM_SPACING) / req.rmax) * 3.0).min(2.0) as u32;
            counts[k as usize] += 1;
            write!(
                out,
                "\x1b[{};{}H\x1b_Ga=p,i={},p={},X={ox},Y={oy},z=-2,C=1,q=2\x1b\\",
                req.disc.y + row + 1,
                req.disc.x + col + 1,
                ARM + k,
                counts[k as usize],
            )?;
        }
        for k in 0..3 {
            for p in counts[k] + 1..=self.arm_counts[k] {
                write!(out, "\x1b_Ga=d,d=i,i={},p={p},q=2\x1b\\", ARM + k as u32)?;
            }
        }
        self.arm_counts = counts;
        write!(out, "\x1b8")
    }

    pub(crate) fn flush(&mut self, out: &mut impl Write) -> io::Result<()> {
        let Some(req) = self.req.take() else {
            if self.geometry.is_some() {
                self.clear_all(out)?;
                out.flush()?;
            }
            return Ok(());
        };
        let cell = cell_px();
        let key = (req.disc, req.sectors, cell.0.to_bits(), cell.1.to_bits());
        if self.geometry != Some(key) {
            if self.geometry.is_some() {
                self.clear_all(out)?;
            }
            let (w, h, pw, ph) = dims(req.disc, cell, BASE_CELL);
            send(
                out,
                BASE,
                Some(-4),
                req.disc,
                w,
                h,
                &base(&req, w, h, pw, ph),
            )?;
            let (w, h, pw, ph) = dims(req.disc, cell, SWEEP_CELL);
            for k in 0..FRAMES {
                let angle = PI / 2.0 - TAU * k as f32 / FRAMES as f32;
                send(
                    out,
                    SWEEP + k,
                    None,
                    req.disc,
                    w,
                    h,
                    &sweep(&req, angle, w, h, pw, ph),
                )?;
            }
            self.geometry = Some(key);
        }
        let want = sweep_frames(req.sweep);
        if self.sweep_shown != want {
            self.show_sweep(out, want, req.disc)?;
        }
        // The arm moves every frame, so every frame flushes.
        self.place_arm(out, &req, cell)?;
        let mut hasher = DefaultHasher::new();
        req.dots.hash(&mut hasher);
        key.hash(&mut hasher);
        let sig = hasher.finish();
        if self.dots.map(|(s, _)| s) != Some(sig) {
            let slot = self.dots.map_or(0, |(_, slot)| 1 - slot);
            let (w, h, pw, ph) = dims(req.disc, cell, DOTS_CELL);
            send(
                out,
                DOTS[slot],
                Some(-1),
                req.disc,
                w,
                h,
                &dots(&req, w, h, pw, ph),
            )?;
            if self.dots.is_some() {
                delete(out, DOTS[1 - slot])?;
            }
            self.dots = Some((sig, slot));
        }
        out.flush()
    }
}

/// Delete every image this process placed; called on exit.
pub(crate) fn clear(out: &mut impl Write) {
    let _ = Kitty::default().clear_all(out);
    let _ = out.flush();
}

fn b64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        s.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    s
}

/// Transmit one RGBA image; with `z` also place it over `disc` (`a=T`), else only store it (`a=t`).
/// The cursor is left where it was.
fn send(
    out: &mut impl Write,
    id: u32,
    z: Option<i32>,
    disc: Rect,
    w: usize,
    h: usize,
    rgba: &[u8],
) -> io::Result<()> {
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
            write!(
                out,
                "\x1b_G{action},f=32,o=z,s={w},v={h},i={id},q=2,m={more};"
            )?;
        } else {
            write!(out, "\x1b_Gm={more};")?;
        }
        out.write_all(chunk)?;
        out.write_all(b"\x1b\\")?;
    }
    write!(out, "\x1b8")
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
        Geo {
            pw,
            ph,
            cx: req.cx,
            cy: req.cy,
            unit: 1.0 / pw,
        }
    }
    fn at(&self, px: usize, py: usize) -> (f32, f32) {
        (
            (px as f32 + 0.5) / self.pw - self.cx,
            self.cy - 2.0 * (py as f32 + 0.5) / self.ph,
        )
    }
}

fn base(req: &Request, w: usize, h: usize, pw: f32, ph: f32) -> Vec<u8> {
    let g = Geo::new(req, pw, ph);
    let mut buf = vec![0u8; w * h * 4];
    let (rmax, step) = (req.rmax, req.rmax / 5.0);
    let rim = rmax / g.unit;
    let rings: Vec<Rgb> = (1..=5)
        .map(|k| mix(xterm(240), xterm(STAGES[5 - k].2), 0.7))
        .collect();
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
                c = mix(
                    c,
                    if i == 4 {
                        mix(*ring, green, 0.4)
                    } else {
                        *ring
                    },
                    a * 0.85,
                );
            }
            if r > step * 0.6 {
                for &(sb, cb) in &bounds {
                    if x * sb + y * cb > 0.0 {
                        c = mix(
                            c,
                            spoke,
                            stroke((x * cb - y * sb).abs() / g.unit, 0.45) * 0.9,
                        );
                    }
                }
            }
            // Rim ticks: every 5 degrees, longer every 30.
            let t = x.atan2(y).rem_euclid(TAU) / (TAU / 72.0);
            let arc = (t - t.round()).abs() * (TAU / 72.0) * rp;
            let len = if (t.round() as i32).rem_euclid(6) == 0 {
                10.0
            } else {
                4.0
            };
            if rim - rp < len {
                c = mix(c, tick, stroke(arc, 0.5) * 0.9);
            }
            c = mix(c, green, stroke(rp, 1.6));
            over(o, c, (rim + 0.5 - rp).clamp(0.0, 1.0));
        }
    }
    buf
}

/// One arm sprite, `d` pixels square: a hot core in a soft phosphor glow. Level 0 (near the centre)
/// is dim, 2 (near the rim) brightest.
fn sprite(d: usize, level: u32) -> Vec<u8> {
    let mut buf = vec![0u8; d * d * 4];
    let r = d as f32 / 2.0;
    let k = level as f32 / 2.0;
    let glow = mix((30, 150, 80), (90, 255, 150), k);
    let core = mix((120, 220, 160), (225, 255, 235), k);
    for y in 0..d {
        for x in 0..d {
            let dist = ((x as f32 + 0.5 - r).powi(2) + (y as f32 + 0.5 - r).powi(2)).sqrt() / r;
            let o = &mut buf[(y * d + x) * 4..][..4];
            over(o, glow, (1.0 - dist).max(0.0).powi(2) * (0.35 + 0.3 * k));
            over(
                o,
                core,
                (1.0 - dist / 0.32).clamp(0.0, 1.0) * (0.6 + 0.4 * k),
            );
        }
    }
    buf
}

/// Trail images and placement counts for the arm at `sweep`: the frame at or behind the arm and the
/// next one, weighted by how far the arm has moved between them. Counts always add up to SUB.
pub(crate) fn sweep_frames(sweep: f32) -> [(u32, u32); 2] {
    let f = ((PI / 2.0 - sweep) / TAU).rem_euclid(1.0) * FRAMES as f32;
    let k = f.floor() as u32 % FRAMES;
    let n = ((f - f.floor()) * SUB as f32).round() as u32;
    let (k, n) = if n == SUB {
        ((k + 1) % FRAMES, 0)
    } else {
        (k, n)
    };
    [(SWEEP + k, SUB - n), (SWEEP + (k + 1) % FRAMES, n)]
}

/// Interleaved gradient noise in [0, 1): a dither threshold per pixel.
fn dither(px: usize, py: usize) -> f32 {
    (52.982_92 * (0.067_110_56 * px as f32 + 0.005_837_15 * py as f32).fract()).fract()
}

/// The fading trail behind an arm at `angle`, at 1/SUB strength; transparent everywhere else. Alpha
/// is dithered so the faint tail survives the 8-bit quantisation at that strength.
fn sweep(req: &Request, angle: f32, w: usize, h: usize, pw: f32, ph: f32) -> Vec<u8> {
    let g = Geo::new(req, pw, ph);
    let mut buf = vec![0u8; w * h * 4];
    let rim = req.rmax / g.unit;
    let green = (60, 255, 140);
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
                let a = t * t * t * 0.16 / SUB as f32 * (0.35 + 0.65 * rp / rim) * edge;
                let a = (a * 255.0 + dither(px, py)).floor().min(255.0) as u8;
                if a > 0 {
                    o.copy_from_slice(&[green.0, green.1, green.2, a]);
                }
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
        let (x0, x1) = (
            (pcx - reach).max(0.0) as usize,
            ((pcx + reach) as usize).min(w.saturating_sub(1)),
        );
        let (y0, y1) = (
            (pcy - reach).max(0.0) as usize,
            ((pcy + reach) as usize).min(h.saturating_sub(1)),
        );
        let core = mix(d.rgb, (255, 255, 255), 0.35);
        for py in y0..=y1 {
            for px in x0..=x1 {
                let dist =
                    ((px as f32 + 0.5 - pcx).powi(2) + (py as f32 + 0.5 - pcy).powi(2)).sqrt();
                let o = &mut buf[(py * w + px) * 4..][..4];
                over(o, d.rgb, (1.0 - dist / reach).max(0.0).powi(2) * 0.5);
                over(o, d.rgb, stroke(dist, rd));
                over(o, core, stroke(dist, rd * 0.55) * 0.8);
                if d.blocked {
                    over(o, d.rgb, stroke((dist - rd * 1.7).abs(), 0.7) * 0.8);
                }
                if d.selected {
                    over(
                        o,
                        (240, 240, 240),
                        stroke((dist - rd * 2.3).abs(), 0.8) * 0.95,
                    );
                }
            }
        }
    }
    buf
}
