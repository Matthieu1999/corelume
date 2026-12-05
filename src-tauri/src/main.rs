#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod sampler;
mod win;

use sampler::{Info, Needs, Sample, Sampler};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry,
};
use tauri_plugin_window_state::StateFlags;
use win::{sensors, tasks, update};

/// 2 minutes at 1 Hz, kept while the window is closed so reopening shows it at once.
const HISTORY: usize = 120;
/// The components, each with its page.
const COMPONENTS: [&str; 5] = ["cpu", "gpu", "memory", "disks", "network"];
/// Readings the Overview can show as tiles, in the catalogue's order (ui/app.js READINGS).
const READINGS: [&str; 25] = [
    "cpu-load", "cpu-temp", "cpu-power", "cpu-clock", "cpu-thread", "gpu-load", "gpu-temp", "gpu-power", "gpu-vram", "gpu-clock", "gpu-fan",
    "gpu-encoder", "mem-used", "mem-commit", "mem-paging", "mem-pagefile", "disk-active", "disk-free", "disk-read", "disk-write",
    "disk-response", "net-down", "net-up", "net-errors", "net-total",
];
/// Every desktop widget lives in this one window, which holds the whole block: a window
/// per widget cost about 25 MB each. Its position comes from the settings, not the
/// window-state plugin.
const WIDGETS_WINDOW: &str = "widgets";
/// Widget kinds and the sizes each comes in (ui/app.js WIDGET_KINDS).
const WIDGET_KINDS: [(&str, &[&str]); 31] = [
    ("card", &["m", "l"]),
    ("reading", &["s", "m"]),
    ("health", &["w"]),
    ("cores", &["l"]),
    ("drives", &["m", "l", "a"]),
    ("gaming", &["w"]),
    ("programs", &["m", "l"]),
    ("program-table", &["w", "l"]),
    ("boost", &["m"]),
    ("threads", &["w"]),
    ("cpu-power", &["m"]),
    ("engines", &["m"]),
    ("gpu-clocks", &["m"]),
    ("gpu-power", &["m"]),
    ("composition", &["m", "l"]),
    ("commit", &["m"]),
    ("modules", &["m"]),
    ("activity", &["m", "l", "a"]),
    ("rw", &["m"]),
    ("drive-health", &["m"]),
    ("traffic", &["m", "l"]),
    ("adapters", &["m", "l"]),
    ("connection", &["m"]),
    ("data-used", &["s"]),
    ("wifi", &["s"]),
    ("streaming", &["w"]),
    ("temperatures", &["w"]),
    ("alerts", &["m", "l"]),
    ("power", &["m"]),
    ("battery", &["s", "m"]),
    ("uptime", &["s"]),
];
/// Orders of the drives widget: fullest first (""), emptiest first, by letter (ui/app.js DRIVE_ORDERS).
const DRIVE_ORDERS: [&str; 3] = ["", "emptiest", "name"];
/// Which volumes the drives widget lists: all (""), the internal or the removable ones.
const DRIVE_WHICH: [&str; 3] = ["", "internal", "removable"];
/// Orders of the drive activity widget: busiest first (""), then as the drives widget.
const ACTIVITY_ORDERS: [&str; 4] = ["", "fullest", "emptiest", "name"];
/// What colours the cores widget: load ("") or temperature.
const CORE_COLOURS: [&str; 2] = ["", "temp"];
/// The column the table of every program is sorted on: processor (""), memory, disk, connections.
const TABLE_ORDERS: [&str; 4] = ["", "memory", "disks", "network"];
/// The volume the read and write widget follows: all drives ("") or one letter.
const VOLUMES: [&str; 27] = [
    "", "A:", "B:", "C:", "D:", "E:", "F:", "G:", "H:", "I:", "J:", "K:", "L:", "M:", "N:", "O:", "P:", "Q:", "R:", "S:", "T:", "U:", "V:", "W:",
    "X:", "Y:", "Z:",
];
/// Logical pixels kept between the block and the screen edges.
const SCREEN_MARGIN: f64 = 16.0;
const THEMES: [&str; 3] = ["system", "light", "dark"];
/// The block is `count` columns of medium widgets wide, or `count` rows of them high.
const MAX_COUNT: u8 = 8;

/// One desktop widget. `of` is the component of a card or a programs list, the reading of a
/// reading widget, an order, a colouring or a volume (see `choices`), empty for the other kinds.
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(default)]
struct Widget {
    kind: String,
    of: String,
    size: String,
    /// The drives widget's volumes: all (""), internal or removable. Left out when empty, so
    /// 1.2 still reads the file.
    #[serde(skip_serializing_if = "String::is_empty")]
    which: String,
}

impl Widget {
    fn new(kind: &str, of: &str, size: &str) -> Self {
        Self { kind: kind.into(), of: of.into(), size: size.into(), which: String::new() }
    }

    /// What `of` may be for a kind.
    fn choices(kind: &str) -> &'static [&'static str] {
        match kind {
            "card" | "programs" => &COMPONENTS,
            "reading" => &READINGS,
            "drives" => &DRIVE_ORDERS,
            "activity" => &ACTIVITY_ORDERS,
            "cores" => &CORE_COLOURS,
            "program-table" => &TABLE_ORDERS,
            "rw" => &VOLUMES,
            _ => &[""],
        }
    }

    /// What `which` may be for a kind.
    fn whiches(kind: &str) -> &'static [&'static str] {
        if kind == "drives" { &DRIVE_WHICH } else { &[""] }
    }

    /// Every distinct widget once, the most a cleaned list holds: each kind's sizes, times its choices.
    fn variants() -> usize {
        WIDGET_KINDS.iter().map(|(kind, sizes)| sizes.len() * Self::choices(kind).len() * Self::whiches(kind).len()).sum()
    }

    fn is_known(&self) -> bool {
        let Some((_, sizes)) = WIDGET_KINDS.iter().find(|(kind, _)| *kind == self.kind) else { return false };
        sizes.contains(&self.size.as_str()) && Self::choices(&self.kind).contains(&self.of.as_str()) && Self::whiches(&self.kind).contains(&self.which.as_str())
    }
}

/// What the widgets show beyond the sample each second, for the sampler to read.
fn widget_needs(widgets: &[Widget]) -> Needs {
    let mut n = Needs::default();
    for w in widgets {
        match (w.kind.as_str(), w.of.as_str()) {
            ("programs", "cpu") => n.programs = true,
            ("programs", "gpu") | ("engines", _) => n.gpu = true,
            ("programs", "memory") | ("composition", _) => n.memory = true,
            ("programs", "disks") => n.disk_programs = true,
            ("programs", "network") => n.net_programs = true,
            ("program-table", _) => (n.programs, n.memory, n.disk_programs, n.net_programs) = (true, true, true, true),
            ("modules", _) => n.modules = true,
            ("activity", _) | ("drive-health", _) => n.drives = true,
            ("connection", _) => n.adapters = true,
            ("wifi", _) => n.wifi = true,
            // Telling a USB drive from an internal one needs its bus.
            ("drives", _) if !w.which.is_empty() => n.drives = true,
            _ => {}
        }
    }
    n
}

#[derive(Deserialize)]
#[serde(untagged)]
enum WidgetList {
    List(Vec<Widget>),
    /// Up to 1.1: one switch per component.
    Switches(BTreeMap<String, bool>),
}

/// Reads the widget list, or the switches of 1.1, which become medium cards.
fn widget_list<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<Widget>, D::Error> {
    Ok(match WidgetList::deserialize(d)? {
        WidgetList::List(list) => list,
        WidgetList::Switches(on) => COMPONENTS.iter().filter(|c| on.get(**c) == Some(&true)).map(|c| Widget::new("card", c, "m")).collect(),
    })
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
struct Settings {
    /// "C" or "F".
    unit: String,
    /// "system", "light" or "dark".
    theme: String,
    /// Desktop widgets, in the order they are laid out.
    #[serde(deserialize_with = "widget_list")]
    widgets: Vec<Widget>,
    /// Off hides the widgets and keeps the list.
    show_widgets: bool,
    /// Widget background, 40 (glass) to 100 (solid) %.
    opacity: u8,
    /// Screen the widgets sit on, by its Windows name ("\\.\DISPLAY2"); "" or an unplugged
    /// screen means the main one.
    screen: String,
    /// Cell of a 5×5 grid over that screen where the widgets sit, 0 to 4 each.
    row: u8,
    col: u8,
    /// Where the user dragged the block instead, in logical pixels from the top-left of that
    /// screen's work area; None follows the grid cell.
    free_spot: Option<[f64; 2]>,
    /// "columns" (the block is `count` medium widgets wide and grows down) or "rows" (`count`
    /// high, growing sideways).
    layout: String,
    count: u8,
    /// Where a short last row (or column) goes: "left" or "right" (top or bottom for rows).
    align: String,
    /// The Overview's "More readings" tiles, in the order the user arranged them.
    readings: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            unit: "C".into(),
            theme: "system".into(),
            widgets: Vec::new(),
            show_widgets: true,
            opacity: 92,
            screen: String::new(),
            row: 0,
            col: 4,
            free_spot: None,
            layout: "columns".into(),
            count: 1,
            align: "left".into(),
            readings: ["cpu-power", "gpu-vram", "mem-paging", "disk-read"].map(String::from).to_vec(),
        }
    }
}

impl Settings {
    /// The file and the page are outside input: keep only values Corelume knows.
    fn clean(mut self) -> Self {
        if self.unit != "F" {
            self.unit = "C".into();
        }
        if !THEMES.contains(&self.theme.as_str()) {
            self.theme = "system".into();
        }
        // 1.1 had one column, rows of two or three, or one row.
        (self.layout, self.count) = match self.layout.as_str() {
            "columns" | "rows" => (self.layout.clone(), self.count.clamp(1, MAX_COUNT)),
            "grid2" => ("columns".into(), 2),
            "grid3" => ("columns".into(), 3),
            "row" => ("rows".into(), 1),
            _ => ("columns".into(), 1),
        };
        self.free_spot = self.free_spot.filter(|spot| spot.iter().all(|v| v.is_finite()));
        if self.align != "right" {
            self.align = "left".into();
        }
        self.row = self.row.min(4);
        self.col = self.col.min(4);
        self.opacity = self.opacity.clamp(40, 100);
        // Known widgets only, each once (one of every widget is allowed), in the user's order.
        let mut seen = Vec::new();
        self.widgets.retain(|w| w.is_known() && !seen.contains(w) && {
            seen.push(w.clone());
            true
        });
        // Known readings only, each once, in the user's order.
        let mut seen = Vec::new();
        self.readings.retain(|id| READINGS.contains(&id.as_str()) && !seen.contains(id) && {
            seen.push(id.clone());
            true
        });
        self
    }
}

/// Top-left corner of the widget block, in logical pixels from the work area's top-left. The
/// block sits in cell (row, col) of a 5×5 grid over the work area and lines up like the
/// cell: left column flush left, right column flush right, centre column centred (same for
/// rows). It may spill past its cell, toward the middle of the screen, but stays on screen.
/// ui/app.js blockStart previews the same maths.
fn block_spot(block: (f64, f64), row: u8, col: u8, area: (f64, f64)) -> (f64, f64) {
    let start = |index: u8, total: f64, size: f64| {
        let cell = total / 5.0;
        let at = cell * index as f64 + SCREEN_MARGIN + (cell - 2.0 * SCREEN_MARGIN - size) * index as f64 / 4.0;
        at.clamp(SCREEN_MARGIN, (total - size - SCREEN_MARGIN).max(SCREEN_MARGIN))
    };
    (start(col, area.0, block.0), start(row, area.1, block.1))
}

/// Where the block goes: where the user left it, kept whole on the screen, or its grid cell.
fn widgets_spot(settings: &Settings, block: (f64, f64), area: (f64, f64)) -> (f64, f64) {
    match settings.free_spot {
        Some([x, y]) => (x.clamp(0.0, (area.0 - block.0).max(0.0)), y.clamp(0.0, (area.1 - block.1).max(0.0))),
        None => block_spot(block, settings.row, settings.col, area),
    }
}

#[derive(Serialize)]
struct Screen {
    /// Windows name, stored in the settings.
    name: String,
    /// "Screen 2 · 2560 × 1440 (main)", with the number Windows shows in Display settings.
    label: String,
    /// Work area (the screen minus the taskbar) in logical pixels, for the Widgets page preview.
    width: f64,
    height: f64,
}

/// "\\.\DISPLAY2" → 2, the number Windows' Display settings "Identify" shows.
fn screen_number(name: &str) -> Option<u32> {
    name.strip_prefix(r"\\.\DISPLAY")?.parse().ok()
}

/// The screen a widget layout uses: the named one if it is plugged in, else the main one.
fn widget_screen(app: &AppHandle, name: &str) -> Option<tauri::Monitor> {
    let all = app.available_monitors().unwrap_or_default();
    all.into_iter().find(|m| !name.is_empty() && m.name().is_some_and(|n| n == name)).or_else(|| app.primary_monitor().ok().flatten())
}

#[tauri::command]
fn list_screens(app: AppHandle) -> Vec<Screen> {
    let main = app.primary_monitor().ok().flatten().and_then(|m| m.name().cloned());
    let mut all: Vec<_> = app.available_monitors().unwrap_or_default().into_iter().filter(|m| m.name().is_some()).collect();
    all.sort_by_key(|m| m.name().and_then(|n| screen_number(n)));
    all.iter()
        .enumerate()
        .filter_map(|(i, m)| {
            let name = m.name()?.clone();
            let number = screen_number(&name).unwrap_or(i as u32 + 1);
            let main = if main.as_ref() == Some(&name) { " (main)" } else { "" };
            let label = format!("Screen {number} · {} × {}{main}", m.size().width, m.size().height);
            let (scale, area) = (m.scale_factor(), m.work_area().size);
            Some(Screen { name, label, width: area.width as f64 / scale, height: area.height as f64 / scale })
        })
        .collect()
}

struct Shared {
    info: Info,
    history: Mutex<VecDeque<Sample>>,
    /// Page open in the main window, "" when it is closed: it picks the sample's detail.
    page: Mutex<String>,
    /// Page a widget asked for before the main window existed.
    pending_page: Mutex<Option<String>>,
    settings: Mutex<Settings>,
    /// The widgets are being moved on the desktop: in front, uncut, not placed by the page.
    unlocked: AtomicBool,
}

struct TrayAutostart(CheckMenuItem<Wry>);

#[derive(Serialize)]
struct Autostart {
    enabled: bool,
    /// Only the installed copy starts with Windows.
    allowed: bool,
}

#[tauri::command]
fn get_info(shared: State<Shared>) -> Info {
    shared.info.clone()
}

#[tauri::command]
fn get_history(shared: State<Shared>) -> Vec<Sample> {
    shared.history.lock().map(|h| h.iter().cloned().collect()).unwrap_or_default()
}

#[tauri::command]
fn set_page(shared: State<Shared>, page: String) {
    if let Ok(mut p) = shared.page.lock() {
        *p = page;
    }
}

// Commands that may create a window are async: on Windows, building a WebView inside a
// synchronous command deadlocks (documented on tauri::WebviewWindowBuilder::new).

/// A widget click: show the main window on that component's page.
#[tauri::command]
async fn open_page(app: AppHandle, shared: State<'_, Shared>, page: String) -> Result<(), String> {
    if app.get_webview_window("main").is_some() {
        let _ = app.emit_to("main", "navigate", &page);
    } else if let Ok(mut p) = shared.pending_page.lock() {
        *p = Some(page);
    }
    show_main(&app);
    Ok(())
}

#[tauri::command]
fn take_page(shared: State<Shared>) -> Option<String> {
    shared.pending_page.lock().ok()?.take()
}

#[tauri::command]
fn get_settings(shared: State<Shared>) -> Settings {
    shared.settings.lock().map(|s| s.clone()).unwrap_or_default()
}

#[tauri::command]
async fn set_settings(app: AppHandle, shared: State<'_, Shared>, settings: Settings) -> Result<(), String> {
    store_settings(&app, &shared, settings)
}

/// Cleans, saves and applies the settings, and tells every window.
fn store_settings(app: &AppHandle, shared: &Shared, settings: Settings) -> Result<(), String> {
    let settings = settings.clean();
    if let Some(path) = settings_file(app) {
        let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
        std::fs::write(path, json).map_err(|e| format!("could not save the settings: {e}"))?;
    }
    // Stored first: a widgets window built here asks for them as it starts.
    if let Ok(mut s) = shared.settings.lock() {
        *s = settings.clone();
    }
    apply_widgets(app, &settings);
    apply_theme(app, &settings.theme);
    let _ = app.emit("settings", settings);
    Ok(())
}

/// "Move on the desktop": the widgets come in front of every window, uncut, and their page
/// lets the whole block be dragged, onto another screen too. Nothing is saved until Done.
#[tauri::command]
async fn unlock_widgets(app: AppHandle, shared: State<'_, Shared>) -> Result<(), String> {
    let window = app.get_webview_window(WIDGETS_WINDOW).ok_or("no widgets on the desktop")?;
    shared.unlocked.store(true, Ordering::SeqCst);
    window.set_always_on_bottom(false).map_err(|e| e.to_string())?;
    // On the event loop, after tao has applied the change above, which resets the styles.
    let w = window.clone();
    app.run_on_main_thread(move || {
        float_above(&w);
        clip_to_boxes(&w, &[], 1.0);
    })
    .map_err(|e| e.to_string())?;
    let _ = app.emit("widgets-unlocked", true);
    Ok(())
}

/// Done: the block's spot becomes its free spot, on the screen under its centre, and the
/// widgets go back under every window.
#[tauri::command]
async fn lock_widgets(app: AppHandle, shared: State<'_, Shared>) -> Result<(), String> {
    let window = app.get_webview_window(WIDGETS_WINDOW).ok_or("no widgets on the desktop")?;
    let (at, size) = (window.outer_position().map_err(|e| e.to_string())?, window.outer_size().map_err(|e| e.to_string())?);
    let centre = (at.x + size.width as i32 / 2, at.y + size.height as i32 / 2);
    let monitor = app
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .find(|m| {
            let (p, s) = (m.position(), m.size());
            (p.x..p.x + s.width as i32).contains(&centre.0) && (p.y..p.y + s.height as i32).contains(&centre.1)
        })
        .or_else(|| app.primary_monitor().ok().flatten())
        .ok_or("no screen")?;
    let (scale, area) = (monitor.scale_factor(), monitor.work_area());
    let mut settings = shared.settings.lock().map(|s| s.clone()).unwrap_or_default();
    settings.screen = monitor.name().cloned().unwrap_or_default();
    settings.free_spot = Some([(at.x - area.position.x) as f64 / scale, (at.y - area.position.y) as f64 / scale]);
    shared.unlocked.store(false, Ordering::SeqCst);
    let _ = window.set_always_on_bottom(true);
    let w = window.clone();
    let _ = app.run_on_main_thread(move || pin_to_desktop(&w));
    let _ = app.emit("widgets-unlocked", false);
    // The page places the block again on the "settings" event: cut, and back at the bottom.
    store_settings(&app, &shared, settings)
}

#[tauri::command]
fn widgets_unlocked(shared: State<Shared>) -> bool {
    shared.unlocked.load(Ordering::SeqCst)
}

/// The widgets window, once its page has laid the block out: the block's size and each
/// widget's box (x, y, width, height), in CSS pixels. The block goes to its spot on the chosen
/// screen, and the window is cut to the boxes, so the gaps and empty corners of the block let
/// clicks through to the desktop.
#[tauri::command]
fn place_widgets(app: AppHandle, window: WebviewWindow, shared: State<Shared>, width: f64, height: f64, boxes: Vec<[f64; 4]>) -> Result<(), String> {
    if window.label() != WIDGETS_WINDOW {
        return Err("only the widgets window places itself".into());
    }
    let fits = |v: f64, max: f64| v.is_finite() && (0.0..=max).contains(&v);
    let ok = fits(width, 20_000.0)
        && fits(height, 20_000.0)
        && boxes.len() <= Widget::variants()
        && boxes.iter().all(|&[x, y, w, h]| fits(x, width) && fits(y, height) && fits(w, width - x) && fits(h, height - y));
    if !ok {
        return Err("widget block out of range".into());
    }
    let settings = shared.settings.lock().map(|s| s.clone()).unwrap_or_default();
    let monitor = widget_screen(&app, &settings.screen).ok_or("no screen")?;
    let (scale, area) = (monitor.scale_factor(), monitor.work_area());
    let size = (area.size.width as f64 / scale, area.size.height as f64 / scale);
    let px = |v: f64| (v * scale).round() as i32;
    // While the user moves the block, only its size follows the page.
    if !shared.unlocked.load(Ordering::SeqCst) {
        let (x, y) = widgets_spot(&settings, (width, height), size);
        // Moved first, so a screen with another scale has taken effect before the size is set.
        window.set_position(PhysicalPosition::new(area.position.x + px(x), area.position.y + px(y))).map_err(|e| e.to_string())?;
    }
    window.set_size(PhysicalSize::new(px(width).max(1) as u32, px(height).max(1) as u32)).map_err(|e| e.to_string())?;
    if !shared.unlocked.load(Ordering::SeqCst) {
        clip_to_boxes(&window, &boxes, scale);
        pin_to_desktop(&window);
    }
    Ok(())
}

#[tauri::command]
fn get_autostart() -> Autostart {
    Autostart { enabled: tasks::autostart(), allowed: tasks::is_installed() }
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Autostart {
    toggle_autostart(enabled);
    let state = get_autostart();
    let _ = app.state::<TrayAutostart>().0.set_checked(state.enabled);
    state
}

/// The newer version on GitHub, or None when this one is the latest.
#[tauri::command]
async fn check_update() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(update::latest).await.map_err(|e| e.to_string())?
}

/// The OliMatthDev Discord server, where new versions are announced.
const DISCORD: &str = "https://discord.gg/UGNhaHZfGu";

/// Opens the Discord server's invite in the default browser.
#[tauri::command]
fn open_discord() -> Result<(), String> {
    if update::open(DISCORD) { Ok(()) } else { Err("cannot open the browser".into()) }
}

/// Starts the latest installer, then quits so the installer can replace Corelume. What runs is
/// asked from GitHub again here, never taken from the page.
#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(update::install_latest).await.map_err(|e| e.to_string())??;
    app.exit(0);
    Ok(())
}

fn toggle_autostart(enabled: bool) {
    if let Err(e) = tasks::set_autostart(enabled) {
        eprintln!("autostart: {e}");
    }
}

fn run_sampler(app: AppHandle, mut sampler: Sampler) {
    loop {
        std::thread::sleep(Duration::from_secs(1));
        let shared = app.state::<Shared>();
        let page = shared.page.lock().map(|p| p.clone()).unwrap_or_default();
        let needs = if page == "widgets" {
            Needs::ALL
        } else {
            shared.settings.lock().map(|s| if s.show_widgets { widget_needs(&s.widgets) } else { Needs::default() }).unwrap_or_default()
        };
        let sample = sampler.tick(&page, needs);
        if let Ok(mut h) = shared.history.lock() {
            if h.len() == HISTORY {
                h.pop_front();
            }
            h.push_back(Sample { detail: None, ..sample.clone() });
        }
        // No window open means no listener: the event is dropped at no cost.
        let _ = app.emit("sample", sample);
    }
}

fn config_file(app: &AppHandle, name: &str) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join(name))
}

fn settings_file(app: &AppHandle) -> Option<PathBuf> {
    config_file(app, "settings.json")
}

fn load_settings(app: &AppHandle) -> Settings {
    settings_file(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|json| serde_json::from_str::<Settings>(&json).ok())
        .unwrap_or_default()
        .clean()
}

/// Remembers whether the window was open, so a logon start restores the last state.
/// Only the user's × marks it closed: Quit or a Windows shutdown keep "open".
fn window_marker(app: &AppHandle) -> Option<PathBuf> {
    config_file(app, "window-open")
}

fn set_window_open(app: &AppHandle, open: bool) {
    if let Some(path) = window_marker(app) {
        let _ = if open { std::fs::write(path, b"1") } else { std::fs::remove_file(path) };
    }
}

/// Set while the main window is being built, so a double click does not build two.
static OPENING: AtomicBool = AtomicBool::new(false);

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    if OPENING.swap(true, Ordering::SeqCst) {
        return;
    }
    // No window yet, or it was closed and its WebView freed: build one from the config.
    // The window-state plugin puts it back on its last screen, position and size.
    // Built on its own thread, which hands the work to the event loop: built right here, from
    // the tray or the single-instance message of a second launch, WebView2 hangs the app.
    let app = app.clone();
    std::thread::spawn(move || {
        if let Some(cfg) = app.config().app.windows.first() {
            if WebviewWindowBuilder::from_config(&app, cfg).and_then(|b| b.build()).is_ok() {
                set_window_open(&app, true);
                if let Some(shared) = app.try_state::<Shared>() {
                    let theme = shared.settings.lock().map(|s| s.theme.clone()).unwrap_or_default();
                    apply_theme(&app, &theme);
                }
            }
        }
        OPENING.store(false, Ordering::SeqCst);
    });
}

/// The title bar follows the chosen theme. "system" lets Windows decide, and the page then
/// reads the system choice through prefers-color-scheme.
fn apply_theme(app: &AppHandle, theme: &str) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_theme(match theme {
            "light" => Some(Theme::Light),
            "dark" => Some(Theme::Dark),
            _ => None,
        });
    }
}

/// Opens the widgets window when the settings show widgets, closes it otherwise. An open
/// window lays itself out again on the "settings" event and calls place_widgets.
fn apply_widgets(app: &AppHandle, settings: &Settings) {
    let wanted = settings.show_widgets && !settings.widgets.is_empty();
    match app.get_webview_window(WIDGETS_WINDOW) {
        Some(w) if !wanted => {
            let _ = w.destroy();
            // Nothing left to move.
            if let Some(shared) = app.try_state::<Shared>() {
                shared.unlocked.store(false, Ordering::SeqCst);
            }
            let _ = app.emit("widgets-unlocked", false);
        }
        None if wanted => {
            if let Err(e) = build_widgets(app) {
                eprintln!("widgets: {e}");
            }
        }
        _ => {}
    }
}

/// Built 1 × 1, so nothing shows until its page has laid the block out and placed it.
fn build_widgets(app: &AppHandle) -> tauri::Result<()> {
    let window = WebviewWindowBuilder::new(app, WIDGETS_WINDOW, WebviewUrl::App("index.html?desktop".into()))
        .title("Corelume widgets")
        .inner_size(1.0, 1.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .skip_taskbar(true)
        .always_on_bottom(true)
        // Never takes focus, not even on a click (WS_EX_NOACTIVATE), so it never comes forward.
        .focused(false)
        .focusable(false)
        .build()?;
    pin_to_desktop(&window);
    Ok(())
}

/// Cuts the window to the widgets' rounded boxes (12 px corners, one pixel wider for their
/// anti-aliased edges): Windows sends clicks outside the region to the window below. No boxes
/// removes the cut.
fn clip_to_boxes(window: &WebviewWindow, boxes: &[[f64; 4]], scale: f64) {
    use windows_sys::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, RGN_OR, SetWindowRgn};
    let Ok(hwnd) = window.hwnd() else { return };
    if boxes.is_empty() {
        unsafe { SetWindowRgn(hwnd.0, std::ptr::null_mut(), 1) };
        return;
    }
    let px = |v: f64| (v * scale).round() as i32;
    let corner = px(24.0);
    unsafe {
        let region = CreateRectRgn(0, 0, 0, 0);
        for &[x, y, w, h] in boxes {
            let part = CreateRoundRectRgn(px(x) - 1, px(y) - 1, px(x + w) + 2, px(y + h) + 2, corner, corner);
            CombineRgn(region, region, part, RGN_OR);
            DeleteObject(part);
        }
        // The window owns the region from here on.
        SetWindowRgn(hwnd.0, region, 1);
    }
}

/// Owned by the desktop window (Progman), a widget comes back up with the desktop on
/// Win+D ("show desktop") instead of being hidden with every other window. As a tool
/// window it never gets a taskbar button: skip_taskbar only hides the button until Explorer
/// restarts, and an elevated Corelume never hears that it did (Windows blocks Explorer's
/// TaskbarCreated message to it). Then it goes to the bottom of the window stack: a new
/// window starts on top, and always-on-bottom only applies on the next move.
fn pin_to_desktop(window: &WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, HWND_BOTTOM};
    let class: Vec<u16> = "Progman".encode_utf16().chain([0]).collect();
    let progman = unsafe { FindWindowW(class.as_ptr(), std::ptr::null()) };
    // No Progman (Explorer restarting): the owner stays as it was.
    set_owner_and_level(window, (!progman.is_null()).then_some(progman), HWND_BOTTOM);
}

/// Unlocked, the widgets float in front of every window. Windows does not let a window owned
/// by the desktop be topmost, so it has no owner until Done pins it again.
fn float_above(window: &WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::HWND_TOPMOST;
    set_owner_and_level(window, Some(std::ptr::null_mut()), HWND_TOPMOST);
}

/// The owner (None keeps it), then the place in the window stack; always a tool window, with
/// no taskbar button.
fn set_owner_and_level(window: &WebviewWindow, owner: Option<windows_sys::Win32::Foundation::HWND>, level: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GWL_EXSTYLE, GWLP_HWNDPARENT, GetWindowLongPtrW, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetWindowLongPtrW,
        SetWindowPos, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
    };
    let Ok(hwnd) = window.hwnd() else { return };
    unsafe {
        if let Some(owner) = owner {
            SetWindowLongPtrW(hwnd.0, GWLP_HWNDPARENT, owner as isize);
        }
        // tao sets WS_EX_APPWINDOW, which would win over WS_EX_TOOLWINDOW.
        let style = GetWindowLongPtrW(hwnd.0, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd.0, GWL_EXSTYLE, (style | WS_EX_TOOLWINDOW as isize) & !(WS_EX_APPWINDOW as isize));
        SetWindowPos(hwnd.0, level, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    }
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Corelume", true, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(app, "autostart", "Start with Windows", tasks::is_installed(), tasks::autostart(), None::<&str>)?;
    app.manage(TrayAutostart(autostart.clone()));
    let quit = MenuItem::with_id(app, "quit", "Quit Corelume", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &autostart, &PredefinedMenuItem::separator(app)?, &quit])?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().expect("bundle icon missing").clone())
        .tooltip("Corelume")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, e| match e.id.as_ref() {
            "open" => show_main(app),
            "autostart" => {
                toggle_autostart(autostart.is_checked().unwrap_or(false));
                // Show what the Run key really holds, whatever happened.
                let _ = autostart.set_checked(tasks::autostart());
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn main() {
    // WebView2 lets environment variables replace the browser it starts and the folder it
    // uses (Microsoft docs, CreateCoreWebView2EnvironmentWithOptions). Any program running
    // as the user can set them, and Corelume may run elevated: drop them before any WebView.
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().to_ascii_uppercase().starts_with("WEBVIEW2_") {
            // SAFETY: first thing in main, before any other thread exists.
            unsafe { std::env::remove_var(&key) };
        }
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let has = |a: &str| args.iter().any(|x| x == a);

    // Called elevated by the installer and uninstaller.
    if has("--install-tasks") {
        std::process::exit(if tasks::install().is_ok() { 0 } else { 1 });
    }
    if has("--remove-tasks") {
        tasks::uninstall();
        return;
    }
    // Run elevated by the sensor task; never opens a window.
    if has(sensors::SENSORS_ARG) {
        sensors::serve();
        return;
    }
    let autostart = has(tasks::AUTOSTART_ARG);

    tauri::Builder::default()
        // First, so a second copy hands over before anything else starts.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_main(app)))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
                .with_denylist(&[WIDGETS_WINDOW])
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_info,
            get_history,
            set_page,
            open_page,
            take_page,
            get_settings,
            set_settings,
            get_autostart,
            set_autostart,
            check_update,
            install_update,
            open_discord,
            list_screens,
            place_widgets,
            unlock_widgets,
            lock_widgets,
            widgets_unlocked
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    set_window_open(window.app_handle(), false);
                    let _ = window.state::<Shared>().page.lock().map(|mut p| p.clear());
                } else {
                    // Widgets come and go with the settings, not with Alt+F4.
                    api.prevent_close();
                }
            }
        })
        .setup(move |app| {
            let (mut sampler, mut info) = Sampler::new()?;
            sampler.remember_links(config_file(app.handle(), "links.json"));
            info.version = app.package_info().version.to_string();
            let settings = load_settings(app.handle());
            app.manage(Shared {
                info,
                history: Mutex::new(VecDeque::with_capacity(HISTORY)),
                page: Mutex::default(),
                pending_page: Mutex::default(),
                settings: Mutex::new(settings.clone()),
                unlocked: AtomicBool::new(false),
            });
            build_tray(app)?;
            let handle = app.handle().clone();
            std::thread::Builder::new().name("sampler".into()).spawn(move || run_sampler(handle, sampler))?;
            apply_widgets(app.handle(), &settings);
            // At logon, reopen only if the window was open last time; any other start opens it.
            let reopen = window_marker(app.handle()).is_some_and(|p| p.exists());
            if !autostart || reopen {
                show_main(app.handle());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start Corelume")
        .run(|_, event| {
            // Closing the window frees its WebView; the app lives on in the tray until Quit.
            if let RunEvent::ExitRequested { code: None, api, .. } = event {
                api.prevent_exit();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_from_outside_are_cleaned() {
        let json = r#"{"unit":"K","theme":"neon","widgets":{"cpu":true,"gpu":false,"evil":true},"row":9,"layout":"x","align":"up","locked":true}"#;
        let s = serde_json::from_str::<Settings>(json).unwrap().clean();
        assert_eq!((s.unit.as_str(), s.theme.as_str(), s.layout.as_str(), s.count, s.align.as_str()), ("C", "system", "columns", 1, "left"));
        assert_eq!(s.widgets, [Widget::new("card", "cpu", "m")], "1.1 switches become medium cards");
        assert!(s.show_widgets && s.opacity == 92, "new fields take their defaults");
        assert_eq!((s.row, s.col), (4, 4), "row clamped, missing col takes its default");
        assert_eq!(s.readings, ["cpu-power", "gpu-vram", "mem-paging", "disk-read"], "missing readings take the default tiles");
        let json = r#"{"readings":["net-up","<img>","cpu-load","net-up"]}"#;
        assert_eq!(serde_json::from_str::<Settings>(json).unwrap().clean().readings, ["net-up", "cpu-load"], "unknown and repeated readings dropped");
        let json = r#"{"readings":[]}"#;
        assert!(serde_json::from_str::<Settings>(json).unwrap().clean().readings.is_empty(), "no tiles is a choice too");
    }

    #[test]
    fn widgets_from_outside_are_cleaned() {
        let json = r#"{"opacity":7,"widgets":[
            {"kind":"card","of":"gpu","size":"l"},
            {"kind":"card","of":"gpu","size":"s"},
            {"kind":"card","of":"<img>","size":"m"},
            {"kind":"reading","of":"net-up","size":"s"},
            {"kind":"reading","of":"cpu","size":"m"},
            {"kind":"health","size":"w"},
            {"kind":"health","of":"cpu","size":"w"},
            {"kind":"drives","size":"l"},
            {"kind":"drives","of":"name","size":"a"},
            {"kind":"drives","of":"biggest","size":"m"},
            {"kind":"drives","of":"emptiest","size":"m","which":"removable"},
            {"kind":"drives","of":"","size":"m","which":"usb"},
            {"kind":"card","of":"cpu","size":"m","which":"removable"},
            {"kind":"programs","of":"memory","size":"l"},
            {"kind":"programs","of":"wifi","size":"m"},
            {"kind":"rw","of":"D:","size":"m"},
            {"kind":"rw","of":"D:\\","size":"m"},
            {"kind":"cores","of":"temp","size":"l"},
            {"kind":"battery","size":"w"},
            {"kind":"clock","size":"s"},
            {"size":"m"}
        ]}"#;
        let s = serde_json::from_str::<Settings>(json).unwrap().clean();
        assert_eq!(
            s.widgets,
            [
                Widget::new("card", "gpu", "l"),
                Widget::new("reading", "net-up", "s"),
                Widget::new("health", "", "w"),
                Widget::new("drives", "", "l"),
                Widget::new("drives", "name", "a"),
                Widget { which: "removable".into(), ..Widget::new("drives", "emptiest", "m") },
                Widget::new("programs", "memory", "l"),
                Widget::new("rw", "D:", "m"),
                Widget::new("cores", "temp", "l")
            ]
        );
        assert_eq!(s.opacity, 40);
        let many = format!(r#"{{"widgets":[{}]}}"#, vec![r#"{"kind":"reading","of":"cpu-load","size":"s"}"#; 600].join(","));
        assert_eq!(serde_json::from_str::<Settings>(&many).unwrap().clean().widgets.len(), 1, "the same widget only once");
        // One of every widget is allowed: all 174 stay.
        let every: Vec<Widget> = WIDGET_KINDS
            .iter()
            .flat_map(|(kind, sizes)| {
                sizes.iter().flat_map(move |size| {
                    Widget::choices(kind)
                        .iter()
                        .flat_map(move |of| Widget::whiches(kind).iter().map(move |which| Widget { which: which.to_string(), ..Widget::new(kind, of, size) }))
                })
            })
            .collect();
        assert_eq!(every.len(), Widget::variants());
        assert_eq!(Widget::variants(), 174);
        let all = Settings { widgets: every.clone(), ..Settings::default() }.clean();
        assert_eq!(all.widgets, every);
    }

    #[test]
    fn widgets_ask_only_for_what_they_show() {
        let needs = |list: &[(&str, &str, &str)]| widget_needs(&list.iter().map(|&(k, of, size)| Widget::new(k, of, size)).collect::<Vec<_>>());
        assert_eq!(needs(&[("card", "cpu", "l"), ("reading", "cpu-clock", "s"), ("drives", "", "m"), ("traffic", "", "m")]), Needs::default());
        assert_eq!(needs(&[("programs", "cpu", "m")]), Needs { programs: true, ..Needs::default() });
        assert_eq!(needs(&[("programs", "gpu", "m"), ("engines", "", "m")]), Needs { gpu: true, ..Needs::default() });
        assert_eq!(needs(&[("program-table", "network", "w")]), Needs { programs: true, memory: true, disk_programs: true, net_programs: true, ..Needs::default() });
        assert_eq!(needs(&[("activity", "", "a"), ("connection", "", "m"), ("wifi", "", "s"), ("modules", "", "m")]),
            Needs { drives: true, adapters: true, wifi: true, modules: true, ..Needs::default() });
        let removable = Widget { which: "removable".into(), ..Widget::new("drives", "", "m") };
        assert_eq!(widget_needs(&[removable]), Needs { drives: true, ..Needs::default() });
    }

    #[test]
    fn screens_keep_the_windows_number() {
        assert_eq!(screen_number(r"\\.\DISPLAY2"), Some(2));
        assert_eq!(screen_number(r"\\.\DISPLAY12"), Some(12));
        assert_eq!(screen_number("Generic PnP Monitor"), None);
    }

    #[test]
    fn layouts_of_1_1_carry_over() {
        let read = |json: &str| {
            let s = serde_json::from_str::<Settings>(json).unwrap().clean();
            (s.layout, s.count)
        };
        assert_eq!(read(r#"{"layout":"column"}"#), ("columns".into(), 1));
        assert_eq!(read(r#"{"layout":"grid2"}"#), ("columns".into(), 2));
        assert_eq!(read(r#"{"layout":"grid3"}"#), ("columns".into(), 3));
        assert_eq!(read(r#"{"layout":"row"}"#), ("rows".into(), 1));
        assert_eq!(read(r#"{"layout":"rows","count":5}"#), ("rows".into(), 5));
        assert_eq!(read(r#"{"layout":"columns","count":40}"#), ("columns".into(), MAX_COUNT));
        assert_eq!(read(r#"{"layout":"columns","count":0}"#), ("columns".into(), 1));
    }

    #[test]
    fn a_free_block_stays_whole_on_its_screen() {
        let area = (1920.0, 1040.0);
        let free = |spot: [f64; 2]| Settings { free_spot: Some(spot), ..Settings::default() };
        assert_eq!(widgets_spot(&free([700.0, 300.0]), (536.0, 400.0), area), (700.0, 300.0));
        assert_eq!(widgets_spot(&free([1800.0, -50.0]), (536.0, 400.0), area), (1920.0 - 536.0, 0.0));
        assert_eq!(widgets_spot(&free([300.0, 300.0]), (2400.0, 400.0), area).0, 0.0, "wider than the screen: from its left edge");
        assert_eq!(widgets_spot(&Settings::default(), (536.0, 400.0), area), block_spot((536.0, 400.0), 0, 4, area), "no free spot: the grid");
        assert_eq!(free([f64::NAN, 4.0]).clean().free_spot, None, "a spot that is not a number is dropped");
    }

    #[test]
    fn the_block_lines_up_with_its_grid_cell() {
        let area = (1920.0, 1040.0);
        let block = (536.0, 400.0);
        // Corners: flush with the edges, 16 px in.
        assert_eq!(block_spot(block, 0, 0, area), (16.0, 16.0));
        assert_eq!(block_spot(block, 0, 4, area), (1920.0 - 16.0 - 536.0, 16.0));
        assert_eq!(block_spot(block, 4, 0, area), (16.0, 1040.0 - 16.0 - 400.0));
        // Centre: centred on the screen.
        assert_eq!(block_spot(block, 2, 2, area), (960.0 - 268.0, 520.0 - 200.0));
        // A block wider than the screen still starts on screen.
        assert_eq!(block_spot((1400.0, 128.0), 0, 4, (1000.0, 600.0)).0, 16.0);
    }
}
