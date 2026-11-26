//! screen_core: the Blitz half of the reMarkable `screen` program. Lays out one HTML page at
//! 1404 px wide, paints the whole document into one tall BGRA image that the Qt side shows in
//! screen-high slices, and handles taps: hit test, `data-action` pressed state, checkbox / radio /
//! `data-toggle` state, repainting only the rectangles that changed.
//!
//! The C interface is at the bottom. Every call answers with a JSON object (a C string that stays
//! valid until the next call); all calls must come from one thread.
//!
//! Tap contract for pages:
//!   data-action="name"            tap adds class `pressed` (removed again by `release`) and is
//!                                 reported as an action.
//!   <a href="...">, data-run="n"  pressed the same way, reported as a system action for the
//!                                 computer: {"type":"open","href"} or {"type":"run","name"}.
//!                                 data-action on the same element wins. Nothing is opened here.
//!   <input type=checkbox|radio>   toggled by Blitz itself (labels work); reported in `values`
//!                                 under `data-name`, else `name`.
//!   data-toggle data-name="n"     tap flips class `checked`; value is true/false.
//!   data-toggle data-name="n" data-value="v"
//!                                 one of a group: tap moves class `checked` to this element;
//!                                 value is the checked element's data-value.
//! A state change must only change how the element's own box (for an input: its label) looks,
//! because only that box is repainted. If its box moves or resizes, the whole page is repainted.
//! `load` can put back the values of an earlier visit (the `values` object a tap reported).

use anyrender::{AntiAliasing, ImageRenderer, PaintScene as _};
use anyrender_vello_cpu::VelloCpuImageRenderer;
use blitz_dom::{
    Attribute, BaseDocument, DocumentConfig, ElementData, EventDriver, FontContext, NodeId, NoopEventHandler, Point, QualName, local_name, ns,
    util::Color,
};
use blitz_html::HtmlDocument;
use blitz_paint::paint_scene;
use blitz_traits::events::{BlitzPointerEvent, BlitzPointerId, MouseEventButtons, PointerCoords, UiEvent};
use blitz_traits::net::{Bytes, NetHandler, NetProvider, Request};
use blitz_traits::shell::{ColorScheme, Viewport};
use parley::fontique::{Blob, Collection, CollectionOptions, GenericFamily, Script, SourceCache};
use peniko::{Fill, kurbo::Rect};
use serde_json::{Map, Value, json};
use std::{
    cell::RefCell,
    ffi::{CStr, CString, c_char},
    panic::{AssertUnwindSafe, catch_unwind},
    sync::Arc,
    time::Instant,
};

pub const W: u32 = 1404;
/// One screen of page: the 1872 px panel minus the 72 px Qt status bar.
pub const SCREEN_H: u32 = 1800;
/// A page shows at most this many screens; the rest is cut off.
const MAX_SCREENS: usize = 8;
/// Taller documents are not painted past this: 8 screens are an 82 MB image, and the tablet has 1 GB.
const MAX_H: u32 = SCREEN_H * MAX_SCREENS as u32;
/// How far above a full screen a slice may end to avoid cutting through a line of text.
const CUT_SEARCH: u32 = 260;

const LATIN: &str = "Noto Sans";
const CJK: &str = "Noto Sans CJK SC";
const MONO: &str = "Noto Mono";

/// Added to every page ahead of its own styles. A page overrides it with any later rule of the
/// same or higher specificity, e.g. `[data-action].pressed { ... }`.
const DEFAULT_CSS: &str = "a[href] { text-decoration: underline; } [data-action].pressed, [data-run].pressed, a[href].pressed { background-color: #000; color: #fff; } [data-toggle].checked { background-color: #000; color: #fff; }";

/// Resolves `data:` and `file:` URLs synchronously inside `fetch`. Replaces blitz-net.
struct LocalNet;
impl NetProvider for LocalNet {
    fn fetch(&self, _doc_id: usize, request: Request, handler: Box<dyn NetHandler>) {
        let url = request.url.to_string();
        let bytes = match request.url.scheme() {
            "data" => data_url::DataUrl::process(&url)
                .map_err(|e| format!("{e:?}"))
                .and_then(|d| d.decode_to_vec().map_err(|e| format!("{e:?}")))
                .map(|d| d.0),
            "file" => request.url.to_file_path().map_err(|()| "not a file path".to_string()).and_then(|p| std::fs::read(p).map_err(|e| e.to_string())),
            other => Err(format!("scheme {other} not supported")),
        };
        match bytes {
            Ok(b) => handler.bytes(url, Bytes::from(b)),
            Err(e) => handler.error(url, e),
        }
    }
}

fn ms(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 100_000.0).round() / 100.0
}

/// A rectangle in document pixels.
#[derive(Clone, Copy, PartialEq, Debug)]
struct Px {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

pub struct Core {
    font_ctx: FontContext,
    doc: Option<HtmlDocument>,
    /// The whole document, W x height, 4 bytes per pixel in Qt's Format_RGB32 order (B, G, R, 255).
    pub pixels: Vec<u8>,
    pub height: u32,
    /// Height of the laid-out document, before it is cut to MAX_H.
    doc_height: u32,
    pressed: Option<NodeId>,
}

fn class_attr() -> QualName {
    QualName::new(None, ns!(), local_name!("class"))
}

fn element(doc: &BaseDocument, id: NodeId) -> Option<&ElementData> {
    doc.get_node(id)?.element_data()
}

/// A `data-*` attribute (these have no static atom, so `local_name!` cannot name them).
fn data<'a>(el: &'a ElementData, name: &str) -> Option<&'a str> {
    el.attrs().iter().find(|a| &*a.name.local == name).map(|a| &*a.value)
}

fn is_input(el: &ElementData, kind: &str) -> bool {
    el.name.local == local_name!("input") && el.attr(local_name!("type")) == Some(kind)
}

fn set_class(doc: &mut BaseDocument, id: NodeId, class: &str, on: bool) {
    let old = element(doc, id).and_then(|el| el.attr(local_name!("class"))).unwrap_or("").to_string();
    let new = old.split_whitespace().filter(|c| *c != class).chain(on.then_some(class)).collect::<Vec<_>>().join(" ");
    doc.mutate().set_attribute(id, class_attr(), &new);
}

fn has_class(el: &ElementData, class: &str) -> bool {
    el.attr(local_name!("class")).is_some_and(|c| c.split_whitespace().any(|c| c == class))
}

/// Height of the laid-out document, including anything that overflows the root element.
fn doc_height(doc: &BaseDocument) -> u32 {
    let layout = doc.root_element().final_layout();
    layout.size.height.max(layout.scrollable_overflow_rect.bottom()).ceil() as u32
}

/// The node under a point and all its ancestors, innermost first.
fn chain(doc: &BaseDocument, x: f32, y: f32) -> Vec<NodeId> {
    std::iter::successors(doc.hit(x, y).map(|h| h.node_id), |&id| doc.get_node(id)?.parent).collect()
}

/// The innermost element of `chain` that has the attribute.
fn nearest(doc: &BaseDocument, chain: &[NodeId], attr: &str) -> Option<NodeId> {
    chain.iter().copied().find(|&id| element(doc, id).is_some_and(|el| data(el, attr).is_some()))
}

/// The innermost element of `chain` that a tap presses: data-action, data-run or a link.
fn button(doc: &BaseDocument, chain: &[NodeId]) -> Option<NodeId> {
    chain.iter().copied().find(|&id| {
        element(doc, id).is_some_and(|el| data(el, "data-action").is_some() || data(el, "data-run").is_some() || (el.name.local == local_name!("a") && el.attr(local_name!("href")).is_some()))
    })
}

/// The element's border box grown by 2 px, clipped to the document.
fn rect_of(doc: &BaseDocument, id: NodeId, height: u32) -> Option<Px> {
    let r = doc.get_client_bounding_rect(id)?;
    let (x0, y0) = ((r.x.floor() - 2.0).max(0.0) as u32, (r.y.floor() - 2.0).max(0.0) as u32);
    let (x1, y1) = (((r.x + r.width).ceil() + 2.0).clamp(0.0, W as f64) as u32, ((r.y + r.height).ceil() + 2.0).clamp(0.0, height as f64) as u32);
    (x1 > x0 && y1 > y0).then_some(Px { x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
}

/// Paints the document region `r` into `out` (r.w * r.h * 4 bytes, left as B, G, R, 255).
/// Returns the milliseconds spent painting and converting.
fn paint_region(doc: &mut BaseDocument, r: Px, out: &mut [u8]) -> (f64, f64) {
    let t = Instant::now();
    // The painter draws what is inside the viewport: scroll it to the region, at the region's size.
    doc.set_viewport_scroll(Point { x: r.x as f64, y: r.y as f64 });
    let mut renderer = VelloCpuImageRenderer::new(r.w, r.h);
    renderer.render(
        |scene| {
            scene.fill(Fill::NonZero, Default::default(), Color::WHITE, Default::default(), &Rect::new(0.0, 0.0, r.w as f64, r.h as f64), AntiAliasing::Enabled);
            paint_scene(scene, doc, 1.0, r.w, r.h, 0, 0);
        },
        out,
    );
    doc.set_viewport_scroll(Point { x: 0.0, y: 0.0 });
    let paint = ms(t);
    let t = Instant::now();
    out.chunks_exact_mut(4).for_each(|p| p.swap(0, 2));
    (paint, ms(t))
}

/// Where each screen-high slice starts, at most MAX_SCREENS of them. A slice ends at the lowest
/// place within CUT_SEARCH rows of a full screen where 8 rows in a row are identical (nothing
/// starts or ends there, so no line of text is cut), or at a full screen if there is no such place.
fn cuts(pixels: &[u8], height: u32) -> Vec<u32> {
    let row = |y: u32| &pixels[(y * W * 4) as usize..((y + 1) * W * 4) as usize];
    let mut cuts = vec![0];
    while cuts.len() < MAX_SCREENS && cuts[cuts.len() - 1] + SCREEN_H < height {
        let full = cuts[cuts.len() - 1] + SCREEN_H;
        cuts.push((full - CUT_SEARCH..=full.min(height - 5)).rev().find(|&y| (y - 4..y + 4).all(|i| row(i) == row(i + 1))).unwrap_or(full));
    }
    cuts
}

impl Core {
    /// Registers the given font files and nothing else (no system font discovery for HTML text).
    pub fn new(font_paths: &[&str]) -> Result<Core, String> {
        let mut font_ctx = FontContext { source_cache: SourceCache::new_shared(), collection: Collection::new(CollectionOptions { shared: false, system_fonts: false }) };
        font_ctx.collection.register_fonts(Blob::new(Arc::new(blitz_dom::BULLET_FONT) as _), None);
        for path in font_paths {
            let data = std::fs::read(path).map_err(|e| format!("font {path}: {e}"))?;
            if font_ctx.collection.register_fonts(Blob::new(Arc::new(data) as _), None).is_empty() {
                return Err(format!("font {path}: no usable face"));
            }
        }
        let mut family = |name: &str| font_ctx.collection.family_id(name);
        let cjk = family(CJK).ok_or(format!("no font family \"{CJK}\" in the given files"))?;
        let latin = family(LATIN).ok_or(format!("no font family \"{LATIN}\" in the given files"))?;
        let mono = family(MONO).unwrap_or(latin);
        [(GenericFamily::SansSerif, latin), (GenericFamily::SystemUi, latin), (GenericFamily::Serif, latin), (GenericFamily::Monospace, mono)]
            .into_iter()
            .for_each(|(generic, first)| font_ctx.collection.set_generic_families(generic, [first, cjk].into_iter()));
        [b"Hani", b"Hira", b"Kana", b"Hang", b"Bopo"].into_iter().for_each(|s| {
            font_ctx.collection.set_fallbacks(Script::from_bytes(*s), std::iter::once(cjk));
        });
        Ok(Core { font_ctx, doc: None, pixels: Vec::new(), height: 0, doc_height: 0, pressed: None })
    }

    /// Parses, styles and lays out a page, with the checkboxes, radios and data-toggles set to
    /// `restore` (a `values` object as `tap` reports it; names it does not mention keep the page's
    /// own state). Nothing is painted yet.
    pub fn load(&mut self, html: &str, restore: &Map<String, Value>) -> Value {
        self.doc = None;
        self.pressed = None;
        let t = Instant::now();
        let mut doc = HtmlDocument::from_html(
            html,
            DocumentConfig {
                viewport: Some(Viewport::new(W, SCREEN_H, 1.0, ColorScheme::Light)),
                net_provider: Some(Arc::new(LocalNet)),
                font_ctx: Some(self.font_ctx.clone()),
                ..Default::default()
            },
        );
        let parent = doc.query_selector("head").ok().flatten().unwrap_or(doc.root_element().id);
        let mut mutator = doc.mutate();
        let style = mutator.create_element(QualName::new(None, ns!(html), local_name!("style")), Vec::<Attribute>::new());
        let css = mutator.create_text_node(DEFAULT_CSS);
        mutator.append_children(style, &[css]);
        mutator.prepend_nodes(parent, &[style]);
        drop(mutator);
        // (element, is an input, should be checked) for every named control `restore` mentions.
        let restored = doc
            .tree()
            .iter()
            .filter_map(|(id, node)| {
                let el = node.element_data()?;
                let want = restore.get(data(el, "data-name").or(el.attr(local_name!("name")))?)?;
                if is_input(el, "checkbox") {
                    Some((id, true, want.as_bool()?))
                } else if is_input(el, "radio") {
                    Some((id, true, want.as_str() == Some(el.attr(local_name!("value")).unwrap_or("on"))))
                } else if data(el, "data-toggle").is_some() {
                    // One of a group (data-value): the saved value is a string or null; a single
                    // toggle: a boolean.
                    match data(el, "data-value") {
                        Some(value) => Some((id, false, want.as_str() == Some(value))),
                        None => Some((id, false, want.as_bool()?)),
                    }
                } else {
                    None
                }
            })
            .collect::<Vec<_>>();
        for (id, input, on) in restored {
            if input {
                // Setting `checked` on an input sets its checkedness, as the DOM property does.
                doc.mutate().set_attribute(id, QualName::new(None, ns!(), local_name!("checked")), if on { "true" } else { "false" });
            } else {
                set_class(&mut doc, id, "checked", on);
            }
        }
        let parse_ms = ms(t);
        let t = Instant::now();
        // LocalNet answers inside fetch, so a second resolve picks up anything requested by the first.
        doc.resolve(0.0);
        doc.resolve(0.0);
        let layout_ms = ms(t);
        let doc_height = doc_height(&doc);
        self.height = doc_height.clamp(SCREEN_H, MAX_H);
        self.doc_height = doc_height;
        self.doc = Some(doc);
        json!({"ok": true, "doc_height": doc_height, "height": self.height, "truncated": doc_height > MAX_H, "parse_ms": parse_ms, "layout_ms": layout_ms})
    }

    /// Paints the whole document into `pixels` and works out the slices.
    pub fn paint(&mut self) -> Value {
        let Some(doc) = self.doc.as_mut() else { return json!({"ok": false, "error": "no page loaded"}) };
        // Zeroed pages from the allocator are not touched until the renderer writes them.
        self.pixels = Vec::new();
        self.pixels = vec![0; (W * self.height * 4) as usize];
        let (paint_ms, convert_ms) = paint_region(doc, Px { x: 0, y: 0, w: W, h: self.height }, &mut self.pixels);
        let t = Instant::now();
        let cuts = cuts(&self.pixels, self.height);
        // Cut off: the document is taller than MAX_H, or the slices ended before the image did.
        let truncated = self.doc_height > MAX_H || cuts[cuts.len() - 1] + SCREEN_H < self.height;
        json!({"ok": true, "width": W, "height": self.height, "cuts": cuts, "truncated": truncated, "paint_ms": paint_ms, "convert_ms": convert_ms, "cuts_ms": ms(t)})
    }

    /// Repaints `rects` into `pixels`; returns the milliseconds spent.
    fn repaint(&mut self, rects: &[Px]) -> f64 {
        let t = Instant::now();
        let doc = self.doc.as_mut().unwrap();
        for r in rects {
            let mut patch = vec![0; (r.w * r.h * 4) as usize];
            paint_region(doc, *r, &mut patch);
            patch.chunks_exact((r.w * 4) as usize).enumerate().for_each(|(i, line)| {
                let at = (((r.y + i as u32) * W + r.x) * 4) as usize;
                self.pixels[at..at + line.len()].copy_from_slice(line);
            });
        }
        ms(t)
    }

    /// Current state of every named checkbox, radio group and data-toggle on the page.
    fn values(&self) -> Map<String, Value> {
        let doc = self.doc.as_ref().unwrap();
        let mut values = Map::new();
        doc.tree().iter().filter_map(|(_, node)| node.element_data().filter(|_| node.flags.is_in_document())).for_each(|el| {
            let name = data(el, "data-name").or(el.attr(local_name!("name")));
            let (Some(name), checked) = (name, el.checkbox_input_checked()) else { return };
            let choice = |on: bool, value: Option<&str>, values: &mut Map<String, Value>| {
                if on {
                    values.insert(name.into(), value.unwrap_or("on").into());
                } else {
                    values.entry(name).or_insert(Value::Null);
                }
            };
            if is_input(el, "checkbox") {
                values.insert(name.into(), checked.unwrap_or(false).into());
            } else if is_input(el, "radio") {
                choice(checked.unwrap_or(false), el.attr(local_name!("value")), &mut values);
            } else if data(el, "data-toggle").is_some() {
                match data(el, "data-value") {
                    Some(value) => choice(has_class(el, "checked"), Some(value), &mut values),
                    None => drop(values.insert(name.into(), has_class(el, "checked").into())),
                }
            }
        });
        values
    }

    /// A finger went down at document coordinates. If it is on a `data-action` element, that
    /// element gets the `pressed` class and is repainted. `target` says whether the finger is on
    /// anything a tap would act on.
    pub fn press(&mut self, x: f32, y: f32) -> Value {
        let height = self.height;
        let Some(doc) = self.doc.as_mut() else { return json!({"ok": false, "error": "no page loaded"}) };
        let t = Instant::now();
        let chain = chain(doc, x, y);
        let action = button(doc, &chain);
        let target = action.is_some() || chain.iter().any(|&id| element(doc, id).is_some_and(|el| data(el, "data-toggle").is_some() || is_input(el, "checkbox") || is_input(el, "radio") || el.name.local == local_name!("label")));
        let hit_ms = ms(t);
        let t = Instant::now();
        // An element still showing `pressed` from the tap before goes back to normal now.
        let previous = self.pressed.take().filter(|&id| Some(id) != action);
        let changed = previous.into_iter().chain(action).collect::<Vec<_>>();
        let before = changed.iter().map(|&id| rect_of(doc, id, height)).collect::<Vec<_>>();
        previous.into_iter().for_each(|id| set_class(doc, id, "pressed", false));
        action.into_iter().for_each(|id| set_class(doc, id, "pressed", true));
        doc.resolve(0.0);
        let rects = changed.iter().map(|&id| rect_of(doc, id, height)).collect::<Vec<_>>();
        let mut reply = json!({"ok": true, "target": target, "hit_ms": hit_ms, "resolve_ms": ms(t)});
        self.pressed = action;
        self.finish(&mut reply, rects != before, &rects.into_iter().flatten().collect::<Vec<_>>());
        reply
    }

    /// A tap at document coordinates (the finger came up where it went down). Applies every
    /// state change it causes, repaints what changed, and reports the action (if any), the
    /// page's values and the repainted rectangles. The `pressed` class from `press` stays on.
    pub fn tap(&mut self, x: f32, y: f32) -> Value {
        let (height, already_pressed) = (self.height, self.pressed);
        let Some(doc) = self.doc.as_mut() else { return json!({"ok": false, "error": "no page loaded"}) };
        let t = Instant::now();
        let chain = chain(doc, x, y);
        let action = button(doc, &chain);
        let toggle = nearest(doc, &chain, "data-toggle");
        let hit_ms = ms(t);

        let t = Instant::now();
        // Checkboxes and radios: let Blitz run its own click handling (it follows labels and
        // radio groups), then see which inputs changed. The box to repaint is the input's label.
        let inputs = |doc: &BaseDocument| doc.tree().iter().filter_map(|(id, node)| Some((id, node.element_data()?.checkbox_input_checked()?))).collect::<Vec<_>>();
        let before = inputs(doc);
        let pointer = |pressed: bool| BlitzPointerEvent {
            id: BlitzPointerId::Finger(1),
            is_primary: true,
            coords: PointerCoords { page_x: x, page_y: y, screen_x: x, screen_y: y, client_x: x, client_y: y },
            button: Default::default(),
            buttons: if pressed { MouseEventButtons::Primary } else { MouseEventButtons::None },
            mods: Default::default(),
            details: Default::default(),
            element: Default::default(),
            active_pointers: Default::default(),
        };
        EventDriver::new(&mut *doc, NoopEventHandler).handle_ui_event(UiEvent::PointerDown(pointer(true)));
        EventDriver::new(&mut *doc, NoopEventHandler).handle_ui_event(UiEvent::PointerUp(pointer(false)));
        // A click focuses the input, and the focus outline would outlive the next tap elsewhere.
        doc.clear_focus();
        let flipped = inputs(doc).into_iter().filter(|now| !before.contains(now)).collect::<Vec<_>>();
        // The input to name in the report: the one that is now checked (of a radio group, the new choice).
        let input = flipped.iter().find(|(_, checked)| *checked).or(flipped.first()).map(|(id, _)| *id);
        let mut changed = flipped
            .iter()
            .map(|&(id, _)| {
                let label = std::iter::successors(Some(id), |&id| doc.get_node(id)?.parent).find(|&id| element(doc, id).is_some_and(|el| el.name.local == local_name!("label")));
                label.unwrap_or(id)
            })
            .collect::<Vec<_>>();

        if let Some(id) = toggle {
            let el = element(doc, id).unwrap();
            let (name, was_checked, one_of_group) = (data(el, "data-name").map(str::to_string), has_class(el, "checked"), data(el, "data-value").is_some());
            if one_of_group {
                let others = doc
                    .tree()
                    .iter()
                    .filter(|(other, node)| *other != id && node.element_data().is_some_and(|el| data(el, "data-toggle").is_some() && has_class(el, "checked") && data(el, "data-name").map(str::to_string) == name))
                    .map(|(other, _)| other)
                    .collect::<Vec<_>>();
                if !was_checked || !others.is_empty() {
                    others.iter().for_each(|&other| set_class(doc, other, "checked", false));
                    set_class(doc, id, "checked", true);
                    changed.extend(others);
                    changed.push(id);
                }
            } else {
                set_class(doc, id, "checked", !was_checked);
                changed.push(id);
            }
        }
        let toggled = !changed.is_empty();
        if let Some(id) = action.filter(|&id| Some(id) != already_pressed) {
            set_class(doc, id, "pressed", true);
            changed.push(id);
        }

        let rects_before = changed.iter().map(|&id| rect_of(doc, id, height)).collect::<Vec<_>>();
        doc.resolve(0.0);
        let rects = changed.iter().map(|&id| rect_of(doc, id, height)).collect::<Vec<_>>();
        let moved = rects != rects_before || doc_height(doc).clamp(SCREEN_H, MAX_H) != height;
        let describe = |id: NodeId| {
            let el = element(doc, id).unwrap();
            el.attr(local_name!("id")).or(data(el, "data-name")).or(el.attr(local_name!("name"))).map(str::to_string).unwrap_or(el.name.local.to_string())
        };
        // The pressed element is a data-action button, or else a data-run element or a link.
        let name = action.and_then(|id| data(element(doc, id)?, "data-action").map(str::to_string));
        let system = action.filter(|_| name.is_none()).and_then(|id| {
            let el = element(doc, id)?;
            match data(el, "data-run") {
                Some(run) => Some(json!({"type": "run", "name": run})),
                None => Some(json!({"type": "open", "href": el.attr(local_name!("href"))?})),
            }
        });
        let mut reply = json!({
            "ok": true,
            "kind": if name.is_some() { "action" } else if system.is_some() { "system" } else if toggled { "toggle" } else { "none" },
            "action": name,
            "system": system,
            "element": action.or(toggle).or(input).map(describe),
            "full": moved,
            "hit_ms": hit_ms,
            "resolve_ms": ms(t),
        });
        self.pressed = action;
        let rects = rects.into_iter().flatten().collect::<Vec<_>>();
        self.finish(&mut reply, moved, &rects);
        reply["values"] = self.values().into();
        reply
    }

    /// Takes the `pressed` class off the element the last tap put it on.
    pub fn release(&mut self) -> Value {
        let height = self.height;
        let (Some(id), Some(doc)) = (self.pressed.take(), self.doc.as_mut()) else { return json!({"ok": true, "rects": [], "full": false}) };
        let t = Instant::now();
        let before = rect_of(doc, id, height);
        set_class(doc, id, "pressed", false);
        doc.resolve(0.0);
        let rect = rect_of(doc, id, height);
        let mut reply = json!({"ok": true, "resolve_ms": ms(t)});
        self.finish(&mut reply, rect != before, &rect.into_iter().collect::<Vec<_>>());
        reply
    }

    /// Repaints after a state change: just `rects`, or the whole page (with new slices) if a box moved.
    fn finish(&mut self, reply: &mut Value, full: bool, rects: &[Px]) {
        reply["full"] = full.into();
        if full {
            let painted = self.paint();
            reply["paint_ms"] = (painted["paint_ms"].as_f64().unwrap_or(0.0) + painted["convert_ms"].as_f64().unwrap_or(0.0)).into();
            reply["cuts"] = painted["cuts"].clone();
            reply["height"] = self.height.into();
            reply["rects"] = json!([[0, 0, W, self.height]]);
        } else {
            reply["paint_ms"] = self.repaint(rects).into();
            reply["rects"] = rects.iter().map(|r| json!([r.x, r.y, r.w, r.h])).collect();
        }
    }
}

// ---------------------------------------------------------------- C interface

thread_local! {
    static CORE: RefCell<Option<Core>> = const { RefCell::new(None) };
    static REPLY: RefCell<CString> = RefCell::new(CString::default());
}

/// Hands a JSON answer to C; the string lives until the next answer.
fn answer(value: Value) -> *const c_char {
    REPLY.with_borrow_mut(|reply| {
        *reply = CString::new(value.to_string()).unwrap_or_default();
        reply.as_ptr()
    })
}

/// Runs `f` on the core. A panic inside Blitz becomes `{"ok":false,"error":...}` and drops the
/// page instead of taking the program down.
fn call(f: impl FnOnce(&mut Core) -> Value) -> *const c_char {
    answer(CORE.with_borrow_mut(|core| match core {
        None => json!({"ok": false, "error": "sc_init has not succeeded"}),
        Some(core) => catch_unwind(AssertUnwindSafe(|| f(core))).unwrap_or_else(|panic| {
            core.doc = None;
            core.pressed = None;
            let message = panic.downcast_ref::<String>().cloned().or(panic.downcast_ref::<&str>().map(|s| s.to_string()));
            json!({"ok": false, "error": format!("panic in screen_core: {}", message.unwrap_or_default())})
        }),
    }))
}

/// `fonts`: font file paths separated by newlines.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sc_init(fonts: *const c_char) -> *const c_char {
    let fonts = unsafe { CStr::from_ptr(fonts) }.to_string_lossy().into_owned();
    let t = Instant::now();
    match catch_unwind(|| Core::new(&fonts.lines().collect::<Vec<_>>())).unwrap_or(Err("panic while registering fonts".into())) {
        Ok(core) => {
            CORE.set(Some(core));
            answer(json!({"ok": true, "fonts_ms": ms(t)}))
        }
        Err(error) => answer(json!({"ok": false, "error": error})),
    }
}

/// `restore`: a JSON object of control values to put back (see `Core::load`), or "{}".
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sc_load(html: *const u8, len: usize, restore: *const c_char) -> *const c_char {
    let html = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(html, len) });
    let restore = serde_json::from_slice::<Map<String, Value>>(unsafe { CStr::from_ptr(restore) }.to_bytes()).unwrap_or_default();
    call(|core| core.load(&html, &restore))
}

#[unsafe(no_mangle)]
pub extern "C" fn sc_paint() -> *const c_char {
    call(Core::paint)
}

/// The image painted by `sc_paint` (and patched by `sc_tap` / `sc_release`): 1404 x height,
/// Format_RGB32. The pointer changes on every `sc_paint`.
#[unsafe(no_mangle)]
pub extern "C" fn sc_pixels() -> *const u8 {
    CORE.with_borrow(|core| core.as_ref().map_or(std::ptr::null(), |c| c.pixels.as_ptr()))
}

#[unsafe(no_mangle)]
pub extern "C" fn sc_press(x: f32, y: f32) -> *const c_char {
    call(|core| core.press(x, y))
}

#[unsafe(no_mangle)]
pub extern "C" fn sc_tap(x: f32, y: f32) -> *const c_char {
    call(|core| core.tap(x, y))
}

#[unsafe(no_mangle)]
pub extern "C" fn sc_release() -> *const c_char {
    call(Core::release)
}
