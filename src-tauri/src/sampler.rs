//! Gathers every source into one `Sample` per tick, plus the static `Info` sent once.

use crate::win::{clock::Clock, cpu_temp, disk, gpu, gpu_use, memory, net, power, sensors::{Admin, Answer}, topology, wifi};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sysinfo::{DiskKind, DiskRefreshKind, Disks, ProcessRefreshKind, ProcessesToUpdate, System};

/// What does not change while Corelume runs. Each `*_error` says why a source is missing.
#[derive(Serialize, Clone)]
pub struct Info {
    /// Filled in by main.
    pub version: String,
    /// Whether the readings that need admin come: from the sensor helper, or from Corelume
    /// itself when it runs elevated.
    pub admin: bool,
    pub cpu_name: String,
    pub cores: Vec<topology::Core>,
    pub tjmax: Option<u32>,
    pub cpu_base_mhz: Option<u32>,
    pub cpu_max_mhz: Option<u32>,
    /// E-cores' best turbo on hybrid CPUs; `cpu_max_mhz` is the P-cores'.
    pub cpu_e_max_mhz: Option<u32>,
    pub temp_error: Option<String>,
    pub gpu_name: Option<String>,
    pub vram_total: Option<u64>,
    pub gpu_rated: Option<gpu::GpuRated>,
    pub gpu_error: Option<String>,
    pub ram_total: u64,
    /// When Corelume and Windows started, in ms since 1970 (Windows: None if unknown).
    pub started: u64,
    pub booted: Option<u64>,
    /// A laptop: the Add dialog offers the battery widget.
    pub battery: bool,
}

/// Detail the desktop widgets show, read whatever page is open: every 3 s for the lists and the
/// Wi-Fi, every 60 s for what the drives and adapters are, once for the memory modules.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Needs {
    pub programs: bool,
    pub memory: bool,
    pub gpu: bool,
    pub disk_programs: bool,
    pub net_programs: bool,
    pub modules: bool,
    pub drives: bool,
    pub adapters: bool,
    pub wifi: bool,
}

impl Needs {
    /// The Widgets page draws every kind of widget, in its editor and its Add dialog.
    pub const ALL: Needs =
        Needs { programs: true, memory: true, gpu: true, disk_programs: true, net_programs: true, modules: true, drives: true, adapters: true, wifi: true };
}

#[derive(Serialize, Clone)]
pub struct Sample {
    /// Load in %, total and per logical processor.
    pub cpu: f32,
    pub threads: Vec<f32>,
    pub clock_ghz: Option<f32>,
    pub cpu_temp: Option<f32>,
    /// Per physical core, in `Info::cores` order; empty when temperatures are unavailable.
    pub core_temps: Vec<Option<f32>>,
    /// Per physical core: busy clock in MHz.
    pub core_clocks: Vec<Option<f32>>,
    pub cpu_vid: Option<f32>,
    /// Package watts, the enabled PL1 and PL2 limits, and "heat" or "power" while held back.
    pub cpu_power: Option<f32>,
    pub cpu_pl1: Option<f32>,
    pub cpu_pl2: Option<f32>,
    pub cpu_limit: Option<cpu_temp::Limit>,
    /// Hard page reads per second, and the page file's use and peak use in %.
    pub paging: Option<f32>,
    pub page_file_pct: Option<f32>,
    pub page_file_peak_pct: Option<f32>,
    pub ram_used: u64,
    pub ram_commit: Option<u64>,
    pub ram_commit_limit: Option<u64>,
    pub ram_cached: Option<u64>,
    /// Bytes per second over physical adapters, and bytes since Corelume started.
    pub net_down: u64,
    pub net_up: u64,
    pub net_rx: u64,
    pub net_tx: u64,
    pub adapters: Vec<AdapterSample>,
    /// Volumes, then the physical drives under them.
    pub disks: Vec<DiskSample>,
    pub drives: Vec<disk::DriveSample>,
    pub gpu: Option<gpu::GpuSample>,
    /// Energy the processor and the graphics card drew since Corelume started, in Wh.
    pub energy_wh: f64,
    pub battery: Option<power::Battery>,
    /// Extra data for the page open in the main window and for the widgets, absent from the history.
    pub detail: Option<Detail>,
}

#[derive(Serialize, Clone)]
pub struct AdapterSample {
    pub name: String,
    /// "Ethernet", "Wi-Fi" or "".
    pub kind: &'static str,
    /// Bytes per second.
    pub down: u64,
    pub up: u64,
    /// Bytes since the adapter came up.
    pub rx: u64,
    pub tx: u64,
    /// Packets with errors or dropped in the last second.
    pub errors: u64,
    pub link_bps: u64,
    /// The fastest link this wired adapter ever had; none for Wi-Fi, whose speed always moves.
    pub usual_bps: Option<u64>,
}

#[derive(Serialize, Clone)]
pub struct DiskSample {
    /// "C:"
    pub mount: String,
    pub label: String,
    /// "SSD", "HDD" or "".
    pub kind: &'static str,
    pub fs: String,
    pub removable: bool,
    pub total: u64,
    pub free: u64,
    /// Bytes per second.
    pub read: u64,
    pub write: u64,
}

#[derive(Serialize, Clone, Default)]
pub struct Detail {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub programs: Option<Vec<Proc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_programs: Option<Vec<Proc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modules: Option<Vec<memory::Module>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory: Option<memory::Breakdown>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adapters: Option<Vec<net::Details>>,
    /// Network page: programs holding open connections.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub net_programs: Option<Vec<NetProc>>,
    /// Disks page: what each drive is, and the programs reading and writing the drives.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drives: Option<Vec<disk::DriveInfo>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_programs: Option<Vec<IoProc>>,
    /// Graphics page: every program using the graphics card, and the card's engine loads.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu_programs: Option<Vec<GpuProc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu_engines: Option<gpu_use::Engines>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wifi: Option<wifi::WifiState>,
}

/// A program's use of the graphics card, its instances added together like Task Manager's rows.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct GpuProc {
    pub name: String,
    pub count: u32,
    /// Engine loads in %, each capped at 100.
    pub engines: gpu_use::Engines,
    /// Dedicated video memory, bytes.
    pub mem: u64,
}

/// A program's reads from and writes to the drives, its instances added together, in bytes per second.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct IoProc {
    pub name: String,
    pub read: u64,
    pub write: u64,
}

/// A program's open connections to other machines, its instances added together.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct NetProc {
    pub name: String,
    pub count: u32,
    pub connections: u32,
}

/// Processes grouped by executable name, like Task Manager's app rows.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Proc {
    pub name: String,
    pub count: u32,
    /// % of the whole CPU.
    pub cpu: f32,
    /// Bytes: working set on the CPU page, private working set on the Memory page (as Task
    /// Manager's Processes tab shows it, so the list adds up to "Programs").
    pub ram: u64,
}

pub struct Sampler {
    sys: System,
    disks: Option<Disks>,
    clock: Option<Clock>,
    admin: Admin,
    gpu: Option<gpu::Gpu>,
    net_prev: HashMap<u64, net::Counter>,
    at: Instant,
    net_rx: u64,
    net_tx: u64,
    modules: Option<Vec<memory::Module>>,
    /// Opened the first time the Memory page is shown.
    mem_counters: Option<memory::Counters>,
    paging: Option<memory::Paging>,
    /// Opened the first time the Graphics page is shown.
    gpu_use: Option<gpu_use::GpuUse>,
    drive_activity: Option<disk::Activity>,
    /// When the drives were last described, which disk numbers, and what they are.
    drive_info: Option<(Instant, Vec<u32>, Vec<disk::DriveInfo>)>,
    /// Each process's disk bytes at the last read, and when that was.
    disk_bytes: HashMap<u32, (u64, u64)>,
    disk_bytes_at: Instant,
    /// What the Overview and the widgets asked for last, and the ticks since: the lists are read
    /// on every third one, starting with the first.
    needs: Needs,
    slow_ticks: u32,
    energy_wh: f64,
    has_battery: bool,
    adapter_info: Option<(Instant, Vec<u64>, Vec<net::Details>)>,
    /// Wired adapter name → its fastest link in bit/s, kept in `links_file`.
    links: HashMap<String, u64>,
    links_file: Option<PathBuf>,
}

impl Sampler {
    pub fn new() -> Result<(Self, Info), String> {
        let mut sys = System::new().map_err(|e| format!("system counters unavailable: {e}"))?;
        sys.refresh_cpu_all();
        sys.refresh_memory();
        let cores = topology::cores();
        let (admin, rated, temp_error) = Admin::open(&cores);
        let has_battery = power::battery().is_some();
        let (gpu, gpu_name, vram_total, gpu_rated, gpu_error) = match gpu::Gpu::open() {
            Ok((g, name, vram, rated)) => (Some(g), Some(name), Some(vram), Some(rated), None),
            Err(e) => (None, None, None, None, Some(e)),
        };
        let info = Info {
            version: String::new(),
            admin: admin.available(),
            cpu_name: clean_cpu_name(sys.cpus().first().map_or("", |c| c.brand())),
            cores,
            tjmax: rated.as_ref().map(|r| r.tjmax),
            cpu_base_mhz: rated.as_ref().and_then(|r| r.base_mhz),
            cpu_max_mhz: rated.as_ref().and_then(|r| r.max_mhz),
            cpu_e_max_mhz: rated.as_ref().and_then(|r| r.e_max_mhz),
            temp_error,
            gpu_name,
            vram_total,
            gpu_rated,
            gpu_error,
            ram_total: sys.total_memory(),
            started: SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64),
            booted: power::booted_ms(),
            battery: has_battery,
        };
        let sampler = Self {
            sys,
            disks: Disks::new_with_refreshed_list().ok(),
            clock: Clock::new(),
            admin,
            gpu,
            net_prev: net::counters(),
            at: Instant::now(),
            net_rx: 0,
            net_tx: 0,
            modules: None,
            mem_counters: None,
            paging: memory::Paging::new(),
            gpu_use: None,
            drive_activity: disk::Activity::new(),
            drive_info: None,
            disk_bytes: HashMap::new(),
            disk_bytes_at: Instant::now(),
            needs: Needs::default(),
            slow_ticks: 0,
            energy_wh: 0.0,
            has_battery,
            adapter_info: None,
            links: HashMap::new(),
            links_file: None,
        };
        Ok((sampler, info))
    }

    /// Remembers each wired adapter's fastest link in `path`, so a link that comes up slower
    /// (a worn cable, a port that renegotiated) shows against its usual speed, even after a restart.
    pub fn remember_links(&mut self, path: Option<PathBuf>) {
        self.links = path.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|json| serde_json::from_str(&json).ok()).unwrap_or_default();
        self.links_file = path;
    }

    // shortcut: the fastest link ever seen is the usual one, so moving to a slower router keeps
    // the warning until links.json is deleted; keep the most frequent speed if users hit that.
    fn usual_link(&mut self, name: &str, bps: u64) -> u64 {
        let usual = self.links.entry(name.to_string()).or_default();
        if bps > *usual {
            *usual = bps;
            if let (Some(path), Ok(json)) = (&self.links_file, serde_json::to_string(&self.links)) {
                let _ = std::fs::write(path, json);
            }
        }
        self.links[name]
    }

    /// `page` is the page open in the main window ("" when it is closed) and `needs` what the
    /// widgets show; they decide the `detail`.
    pub fn tick(&mut self, page: &str, needs: Needs) -> Sample {
        self.sys.refresh_cpu_usage();
        self.sys.refresh_memory();
        let secs = self.at.elapsed().as_secs_f64().max(0.001);
        self.at = Instant::now();
        let per_sec = |bytes: u64| (bytes as f64 / secs) as u64;

        let now = net::counters();
        let mut adapters = Vec::new();
        for (luid, c) in &now {
            if let Some(p) = self.net_prev.get(luid).map(|p| (p.rx, p.tx, p.errors)) {
                let usual_bps = (c.kind == "Ethernet" && c.link_bps > 0).then(|| self.usual_link(&c.name, c.link_bps));
                adapters.push(AdapterSample {
                    name: c.name.clone(),
                    kind: c.kind,
                    down: per_sec(c.rx.saturating_sub(p.0)),
                    up: per_sec(c.tx.saturating_sub(p.1)),
                    rx: c.rx,
                    tx: c.tx,
                    errors: c.errors.saturating_sub(p.2),
                    link_bps: c.link_bps,
                    usual_bps,
                });
            }
        }
        adapters.sort_by(|a, b| a.name.cmp(&b.name));
        let (rx, tx) = net_delta(&self.net_prev, &now);
        let luids: Vec<u64> = now.keys().copied().collect();
        self.net_prev = now;
        self.net_rx += rx;
        self.net_tx += tx;

        let disks = self.disks.as_mut().map_or_else(Vec::new, |d| {
            d.refresh_specifics(true, DiskRefreshKind::nothing().with_storage().with_io_usage());
            d
                .iter()
                .map(|d| {
                    let usage = d.usage();
                    DiskSample {
                        mount: d.mount_point().to_string_lossy().trim_end_matches('\\').to_string(),
                        label: d.name().to_string_lossy().into_owned(),
                        kind: match d.kind() {
                            DiskKind::SSD => "SSD",
                            DiskKind::HDD => "HDD",
                            _ => "",
                        },
                        fs: d.file_system().to_string_lossy().into_owned(),
                        removable: d.is_removable(),
                        total: d.total_space(),
                        free: d.available_space(),
                        read: per_sec(usage.read_bytes),
                        write: per_sec(usage.written_bytes),
                    }
                })
                .collect::<Vec<_>>()
        });
        let mut disks = disks;
        disks.sort_by(|a, b| a.mount.cmp(&b.mount));
        let drives = self.drive_activity.as_mut().map_or_else(Vec::new, disk::Activity::read);

        // Each page's verdict on the Overview needs its detail. Programs cost about 35 ms on a busy
        // PC, so on the page that stays open for hours, as for the widgets, they are read every 3 s
        // and the UI keeps the last ones. Drive health and adapter addresses change rarely: 60 s.
        let needs = if page == "overview" { Needs { programs: true, memory: true, gpu: true, drives: true, adapters: true, ..needs } } else { needs };
        if needs != self.needs {
            (self.needs, self.slow_ticks) = (needs, 0);
        }
        let slow = needs != Needs::default() && {
            self.slow_ticks = self.slow_ticks.wrapping_add(1);
            self.slow_ticks % 3 == 1
        };
        let Answer { readings: r, disk: mut disk_now } = self.admin.read(page == "disks" || (needs.disk_programs && slow));
        let mut detail = match page {
            "cpu" => Some(Detail { programs: Some(top(self.processes(), usize::MAX, |p| p.cpu)), ..Detail::default() }),
            "memory" => {
                let (memory_programs, memory) = self.memory_detail();
                Some(Detail { memory_programs, memory, modules: Some(self.modules.get_or_insert_with(memory::modules).clone()), ..Detail::default() })
            }
            "network" => Some(Detail { adapters: Some(net::details(&luids)), net_programs: Some(self.net_programs()), ..Detail::default() }),
            "disks" => Some(Detail { drives: Some(self.drive_info(&drives)), disk_programs: self.disk_programs(disk_now.take()), ..Detail::default() }),
            "gpu" => self.gpu_detail().map(|(procs, engines)| Detail { gpu_programs: Some(procs), gpu_engines: Some(engines), ..Detail::default() }),
            _ => None,
        };
        if needs != Needs::default() {
            let d = detail.get_or_insert_with(Detail::default);
            if needs.drives && d.drives.is_none() {
                d.drives = Some(self.drive_info(&drives));
            }
            if needs.adapters && d.adapters.is_none() {
                d.adapters = Some(self.adapter_info(&luids));
            }
            if needs.modules && d.modules.is_none() {
                d.modules = Some(self.modules.get_or_insert_with(memory::modules).clone());
            }
            if slow {
                if needs.programs && d.programs.is_none() {
                    d.programs = Some(top(self.processes(), usize::MAX, |p| p.cpu));
                }
                if needs.memory && d.memory.is_none() {
                    (d.memory_programs, d.memory) = self.memory_detail();
                }
                if needs.gpu
                    && d.gpu_programs.is_none()
                    && let Some((procs, engines)) = self.gpu_detail()
                {
                    (d.gpu_programs, d.gpu_engines) = (Some(procs), Some(engines));
                }
                if needs.net_programs && d.net_programs.is_none() {
                    d.net_programs = Some(self.net_programs());
                }
                if needs.disk_programs && page != "disks" {
                    d.disk_programs = self.disk_programs(disk_now.take());
                }
                if needs.wifi {
                    d.wifi = Some(wifi::read());
                }
            }
        }
        if page != "disks" && !needs.disk_programs {
            // Rates need two reads in a row: start over when the page or a widget asks again.
            self.disk_bytes.clear();
        }

        let commit = memory::commit_and_cache();
        let (paging, page_file_pct, page_file_peak_pct) = self.paging.as_mut().map_or((None, None, None), memory::Paging::read);
        let gpu = self.gpu.as_ref().and_then(gpu::Gpu::read);
        let watts = r.power.unwrap_or(0.0) + gpu.as_ref().and_then(|g| g.power_w).unwrap_or(0.0);
        self.energy_wh += watts as f64 * secs / 3600.0;
        Sample {
            cpu: self.sys.global_cpu_usage(),
            threads: self.sys.cpus().iter().map(|c| c.usage()).collect(),
            clock_ghz: self.clock.as_mut().and_then(Clock::ghz),
            cpu_temp: r.package,
            core_temps: r.cores,
            core_clocks: r.clocks,
            cpu_vid: r.vid,
            cpu_power: r.power,
            cpu_pl1: r.pl1,
            cpu_pl2: r.pl2,
            cpu_limit: r.limit,
            paging,
            page_file_pct,
            page_file_peak_pct,
            ram_used: self.sys.used_memory(),
            ram_commit: commit.map(|c| c.0),
            ram_commit_limit: commit.map(|c| c.1),
            ram_cached: commit.map(|c| c.2),
            net_down: per_sec(rx),
            net_up: per_sec(tx),
            net_rx: self.net_rx,
            net_tx: self.net_tx,
            adapters,
            disks,
            drives,
            gpu,
            energy_wh: self.energy_wh,
            battery: if self.has_battery { power::battery() } else { None },
            detail,
        }
    }

    /// Refreshing every process costs about 20 ms on a busy PC: the Processor page asks every
    /// second, the Overview every 3 s.
    fn processes(&mut self) -> Vec<Proc> {
        self.sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_cpu().with_memory());
        let threads = self.sys.cpus().len().max(1) as f32;
        let mut by_name: HashMap<String, Proc> = HashMap::new();
        for p in self.sys.processes().values() {
            let name = p.name().to_string_lossy().into_owned();
            let e = by_name.entry(name.clone()).or_insert(Proc { name, count: 0, cpu: 0.0, ram: 0 });
            e.count += 1;
            e.cpu += p.cpu_usage() / threads;
            e.ram += p.memory();
        }
        by_name.into_values().collect()
    }
}

impl Sampler {
    /// Every program's private memory, largest first, and where all the memory goes.
    fn memory_detail(&mut self) -> (Option<Vec<Proc>>, Option<memory::Breakdown>) {
        if self.mem_counters.is_none() {
            self.mem_counters = memory::Counters::new();
        }
        let total = self.sys.total_memory();
        let read = self.mem_counters.as_mut().and_then(|c| c.read(total));
        // Every program, so the Memory page can sort, filter and follow growth.
        let programs = read.as_ref().map(|(_, sets)| {
            let procs = sets
                .iter()
                .filter(|(name, _)| name.as_str() != "Memory Compression")
                .map(|(name, &(ram, count))| Proc { name: name.clone(), count, cpu: 0.0, ram })
                .collect();
            top(procs, usize::MAX, |p| p.ram as f32)
        });
        (programs, read.map(|(b, _)| b))
    }

    /// The programs using the graphics card, and its engines' loads.
    fn gpu_detail(&mut self) -> Option<(Vec<GpuProc>, gpu_use::Engines)> {
        if self.gpu_use.is_none() {
            self.gpu_use = gpu_use::GpuUse::new();
        }
        let (procs, engines) = self.gpu_use.as_mut().and_then(gpu_use::GpuUse::read)?;
        Some((self.gpu_programs(procs), engines))
    }

    /// What each drive is, read again every 60 s or when a drive comes or goes.
    fn drive_info(&mut self, drives: &[disk::DriveSample]) -> Vec<disk::DriveInfo> {
        let numbers: Vec<u32> = drives.iter().map(|d| d.disk).collect();
        let stale = self.drive_info.as_ref().is_none_or(|(at, known, _)| at.elapsed() > Duration::from_secs(60) || *known != numbers);
        if stale {
            self.drive_info = Some((Instant::now(), numbers.clone(), disk::info(&numbers)));
        }
        self.drive_info.as_ref().map(|(_, _, list)| list.clone()).unwrap_or_default()
    }

    /// The adapters' addresses for the Overview, read again every 60 s or when an adapter comes
    /// or goes; the Network page reads them every second.
    fn adapter_info(&mut self, luids: &[u64]) -> Vec<net::Details> {
        let mut known = luids.to_vec();
        known.sort_unstable();
        let stale = self.adapter_info.as_ref().is_none_or(|(at, ids, _)| at.elapsed() > Duration::from_secs(60) || *ids != known);
        if stale {
            self.adapter_info = Some((Instant::now(), known, net::details(luids)));
        }
        self.adapter_info.as_ref().map(|(_, _, list)| list.clone()).unwrap_or_default()
    }

    /// Each program's drive reads and writes since the last read, in bytes per second, all
    /// drives together: Windows does not split them by drive. None without admin, and on the
    /// first read, which only sets the starting point.
    fn disk_programs(&mut self, now: Option<HashMap<u32, (u64, u64)>>) -> Option<Vec<IoProc>> {
        let now = now?;
        let secs = self.disk_bytes_at.elapsed().as_secs_f64().max(0.001);
        self.disk_bytes_at = Instant::now();
        let prev = std::mem::replace(&mut self.disk_bytes, now);
        if prev.is_empty() {
            return None;
        }
        self.sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        let mut by_name: HashMap<String, IoProc> = HashMap::new();
        for (pid, &(read, written)) in &self.disk_bytes {
            // A process id reused by a new process starts below the old totals: skip it this tick.
            let Some(&(r0, w0)) = prev.get(pid).filter(|(r0, w0)| read >= *r0 && written >= *w0) else { continue };
            if read == r0 && written == w0 {
                continue;
            }
            let Some(p) = self.sys.process(sysinfo::Pid::from_u32(*pid)) else { continue };
            let name = p.name().to_string_lossy().into_owned();
            let e = by_name.entry(name.clone()).or_insert(IoProc { name, read: 0, write: 0 });
            e.read += ((read - r0) as f64 / secs) as u64;
            e.write += ((written - w0) as f64 / secs) as u64;
        }
        Some(by_name.into_values().collect())
    }

    /// Programs holding open connections to other machines, with their instance count.
    fn net_programs(&mut self) -> Vec<NetProc> {
        let conns = net::connections();
        self.sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        let mut by_name: HashMap<String, NetProc> = HashMap::new();
        for (pid, p) in self.sys.processes() {
            let name = p.name().to_string_lossy().into_owned();
            let e = by_name.entry(name.clone()).or_insert(NetProc { name, count: 0, connections: 0 });
            e.count += 1;
            e.connections += conns.get(&pid.as_u32()).copied().unwrap_or(0);
        }
        by_name.into_values().filter(|p| p.connections > 0).collect()
    }

    /// Names the processes using the card and adds up the instances of one program.
    fn gpu_programs(&mut self, procs: Vec<gpu_use::ProcUse>) -> Vec<GpuProc> {
        self.sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        let mut by_name: HashMap<String, GpuProc> = HashMap::new();
        for (pid, e, mem) in procs {
            let busy = e.d3.max(e.compute).max(e.copy).max(e.encode).max(e.decode);
            if pid == 0 || (mem == 0 && busy < 0.05) {
                continue;
            }
            let name = self.sys.process(sysinfo::Pid::from_u32(pid)).map_or_else(|| format!("Process {pid}"), |p| p.name().to_string_lossy().into_owned());
            let p = by_name.entry(name.clone()).or_insert(GpuProc { name, count: 0, engines: gpu_use::Engines::default(), mem: 0 });
            p.count += 1;
            p.mem += mem;
            let t = &mut p.engines;
            (t.d3, t.compute, t.copy, t.encode, t.decode) =
                ((t.d3 + e.d3).min(100.0), (t.compute + e.compute).min(100.0), (t.copy + e.copy).min(100.0), (t.encode + e.encode).min(100.0), (t.decode + e.decode).min(100.0));
        }
        by_name.into_values().collect()
    }
}

/// The `n` largest by `key`, largest first; idle "System Idle Process" never makes the list.
fn top(mut procs: Vec<Proc>, n: usize, key: impl Fn(&Proc) -> f32) -> Vec<Proc> {
    procs.retain(|p| p.name != "System Idle Process");
    procs.sort_by(|a, b| key(b).total_cmp(&key(a)));
    procs.truncate(n);
    procs
}

/// Bytes moved between two counter snapshots. Only adapters present in both count, and a
/// counter that went backwards (adapter reset) counts as zero, so a Wi-Fi link coming up
/// never shows its whole since-boot total as one giant spike.
fn net_delta(prev: &HashMap<u64, net::Counter>, now: &HashMap<u64, net::Counter>) -> (u64, u64) {
    now.iter()
        .filter_map(|(id, c)| prev.get(id).map(|p| (c.rx.saturating_sub(p.rx), c.tx.saturating_sub(p.tx))))
        .fold((0, 0), |(a, b), (i, o)| (a + i, b + o))
}

/// "Intel(R) Core(TM) i7-8700K CPU @ 3.70GHz" → "Intel Core i7-8700K".
fn clean_cpu_name(brand: &str) -> String {
    let brand = brand.replace("(R)", "").replace("(TM)", "");
    let brand = brand.split(" @ ").next().unwrap_or_default();
    brand.split_whitespace().filter(|w| *w != "CPU" && *w != "Processor").collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(rows: &[(u64, u64, u64)]) -> HashMap<u64, net::Counter> {
        rows.iter().map(|&(id, rx, tx)| (id, net::Counter { name: format!("if{id}"), rx, tx, errors: 0, link_bps: 0, kind: "" })).collect()
    }

    #[test]
    fn net_delta_ignores_new_and_reset_adapters() {
        let prev = snap(&[(1, 1_000, 500), (2, 9_000, 9_000)]);
        // Adapter 1 moved 300/100 bytes, adapter 2 was reset, adapter 3 just appeared.
        let now = snap(&[(1, 1_300, 600), (2, 10, 10), (3, 5_000_000_000, 1)]);
        assert_eq!(net_delta(&prev, &now), (300, 100));
        assert_eq!(net_delta(&HashMap::new(), &now), (0, 0));
    }

    #[test]
    fn top_sorts_and_skips_idle() {
        let p = |name: &str, cpu: f32| Proc { name: name.into(), count: 1, cpu, ram: 0 };
        let list = top(vec![p("a", 1.0), p("System Idle Process", 90.0), p("b", 5.0), p("c", 3.0)], 2, |p| p.cpu);
        assert_eq!(list.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["b", "c"]);
    }

    #[test]
    #[ignore = "reads this machine's sensors: cargo test -- --ignored --nocapture"]
    fn live_sources() {
        let (mut sampler, info) = Sampler::new().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1500));
        sampler.tick("memory", Needs::default());
        std::thread::sleep(std::time::Duration::from_millis(1000));
        let s = sampler.tick("memory", Needs::default());
        let kinds: String = info.cores.iter().map(|c| c.kind).collect();
        let clusters: Vec<u32> = info.cores.iter().map(|c| c.cluster).collect();
        println!("cpu {:?}, cores {kinds}, clusters {clusters:?}", info.cpu_name);
        println!("temps: tjmax {:?}, error {:?}, package {:?}", info.tjmax, info.temp_error, s.cpu_temp);
        println!("power {:?} W, PL1 {:?}, PL2 {:?}, limit {:?}, vid {:?}", s.cpu_power, s.cpu_pl1, s.cpu_pl2, s.cpu_limit, s.cpu_vid);
        println!("gpu {:?} vram {:?} error {:?}", info.gpu_name, info.vram_total, info.gpu_error);
        if let Some(g) = &s.gpu {
            println!("gpu load {:?} temp {:?} power {:?}/{:?} clock {:?}/{:?} enc {:?} pcie {:?} held {:?}", g.load, g.temp, g.power_w, g.power_limit_w, g.clock_mhz, g.mem_clock_mhz, g.encoder, g.pcie, g.held_by);
        }
        println!("cpu {:.1}% clock {:?} GHz, ram {} / {} MB, commit {:?}, cached {:?}", s.cpu, s.clock_ghz, s.ram_used >> 20, info.ram_total >> 20, s.ram_commit.map(|b| b >> 20), s.ram_cached.map(|b| b >> 20));
        for d in &s.disks {
            println!("disk {} {:?} {} {} free {} / {} GB, r {} w {} B/s", d.mount, d.label, d.kind, d.fs, d.free >> 30, d.total >> 30, d.read, d.write);
        }
        for a in &s.adapters {
            println!("net {:?} down {} up {}", a.name, a.down, a.up);
        }
        let detail = s.detail.unwrap();
        println!("modules {:?}", detail.modules);
        println!("breakdown {:?}", detail.memory);
        let mp = detail.memory_programs.unwrap();
        println!("{} memory programs, largest {:?}", mp.len(), mp.iter().take(5).map(|p| (&p.name, p.count, p.ram >> 20)).collect::<Vec<_>>());
        println!("paging {:?} reads/s, page file {:?} % (peak {:?} %)", s.paging, s.page_file_pct, s.page_file_peak_pct);
        println!("modules {:?}", detail.modules.as_ref().map(|m| m.iter().map(|m| (&m.slot, &m.bank, m.speed, m.configured)).collect::<Vec<_>>()));
        println!("max turbo P {:?} E {:?} MHz, base {:?} MHz", info.cpu_max_mhz, info.cpu_e_max_mhz, info.cpu_base_mhz);
        let programs = sampler.tick("cpu", Needs::default()).detail.unwrap().programs.unwrap();
        println!("{} programs, busiest {:?}", programs.len(), programs.iter().take(5).map(|p| (&p.name, p.count, p.cpu, p.ram >> 20)).collect::<Vec<_>>());
        if let Some(g) = &s.gpu {
            println!("gpu margin {:?} °C, pstate {:?}, rated {:?}", g.temp_margin, g.pstate, info.gpu_rated.as_ref().map(|r| (r.power_limit_min_w, r.power_limit_max_w)));
        }
        sampler.tick("gpu", Needs::default());
        std::thread::sleep(std::time::Duration::from_millis(1000));
        let at = std::time::Instant::now();
        let gd = sampler.tick("gpu", Needs::default()).detail.unwrap();
        println!("gpu page tick {:?}", at.elapsed());
        println!("gpu engines {:?}", gd.gpu_engines);
        let mut gp = gd.gpu_programs.unwrap();
        gp.sort_by_key(|p| std::cmp::Reverse(p.mem));
        println!("{} gpu programs: {:?}", gp.len(), gp.iter().take(6).map(|p| (&p.name, p.count, p.mem >> 20, p.engines.d3, p.engines.decode)).collect::<Vec<_>>());
        let ov = sampler.tick("overview", Needs::default()).detail.unwrap();
        println!("overview detail: {} programs, {} memory programs, {} gpu programs, engines {}, breakdown {}, {} drives, {} adapters",
            ov.programs.map_or(0, |p| p.len()), ov.memory_programs.map_or(0, |p| p.len()), ov.gpu_programs.map_or(0, |p| p.len()),
            ov.gpu_engines.is_some(), ov.memory.is_some(), ov.drives.map_or(0, |d| d.len()), ov.adapters.map_or(0, |a| a.len()));
        let ov2 = sampler.tick("overview", Needs::default()).detail.unwrap();
        println!("overview second tick: programs {}, drives {}", ov2.programs.is_some(), ov2.drives.is_some());
        let nd = sampler.tick("network", Needs::default());
        let detail = nd.detail.unwrap();
        for a in detail.adapters.unwrap() {
            println!("adapter {:?} {:?} link {} ips {:?} gateways {:?} dns {:?} metric {}", a.name, a.description, a.link_bps, a.ips, a.gateways, a.dns, a.metric);
        }
        for a in &nd.adapters {
            println!("net sample {:?} kind {} errors {} link {} usual {:?} rx {} MB", a.name, a.kind, a.errors, a.link_bps, a.usual_bps, a.rx >> 20);
        }
        let mut np = detail.net_programs.unwrap();
        np.sort_by_key(|p| std::cmp::Reverse(p.connections));
        println!("{} net programs: {:?}", np.len(), np.iter().take(8).map(|p| (&p.name, p.count, p.connections)).collect::<Vec<_>>());
        sampler.tick("disks", Needs::default());
        std::thread::sleep(std::time::Duration::from_millis(1000));
        let at = std::time::Instant::now();
        let ds = sampler.tick("disks", Needs::default());
        println!("disks page tick {:?}", at.elapsed());
        for d in &ds.drives {
            println!("drive {} {:?} active {:.1} % resp {:.2} ms r {} w {} q {}", d.disk, d.mounts, d.active, d.response_ms, d.read, d.write, d.queue);
        }
        let dd = ds.detail.unwrap();
        println!("drive info {:?}", dd.drives);
        match dd.disk_programs {
            Some(mut dp) => {
                dp.sort_by_key(|p| std::cmp::Reverse(p.read + p.write));
                println!("{} disk programs: {:?}", dp.len(), dp.iter().take(6).map(|p| (&p.name, p.read, p.write)).collect::<Vec<_>>());
            }
            None => println!("disk programs need admin (admin readings: {})", info.admin),
        }
        assert!(!info.cores.is_empty());
        assert_eq!(s.threads.len(), info.cores.iter().map(|c| c.threads.len()).sum::<usize>());
    }

    #[test]
    #[ignore = "reads this machine's sensors: cargo test widget_detail -- --ignored --nocapture"]
    fn live_widget_detail() {
        let (mut sampler, info) = Sampler::new().unwrap();
        println!("started {} booted {:?} battery {} admin {}", info.started, info.booted, info.battery, info.admin);
        for n in 0..5 {
            std::thread::sleep(Duration::from_millis(1000));
            let at = Instant::now();
            let s = sampler.tick("", Needs::ALL);
            let took = at.elapsed();
            let d = s.detail.unwrap_or_default();
            let len = |v: Option<usize>| v.map_or("-".to_string(), |n| n.to_string());
            println!(
                "tick {n} ({took:?}): programs {} memory {} gpu {} disk {} net {} modules {} drives {} adapters {} wifi {:?} energy {:.4} Wh battery {:?}",
                len(d.programs.as_ref().map(Vec::len)),
                len(d.memory_programs.as_ref().map(Vec::len)),
                len(d.gpu_programs.as_ref().map(Vec::len)),
                len(d.disk_programs.as_ref().map(Vec::len)),
                len(d.net_programs.as_ref().map(Vec::len)),
                len(d.modules.as_ref().map(Vec::len)),
                len(d.drives.as_ref().map(Vec::len)),
                len(d.adapters.as_ref().map(Vec::len)),
                d.wifi,
                s.energy_wh,
                s.battery
            );
        }
        assert!(sampler.tick("", Needs::default()).detail.is_none(), "no page and no widget: no detail");
    }

    #[test]
    fn cpu_names_are_cleaned() {
        assert_eq!(clean_cpu_name("Intel(R) Core(TM) i5-12600K"), "Intel Core i5-12600K");
        assert_eq!(clean_cpu_name("Intel(R) Core(TM) i7-8700K CPU @ 3.70GHz"), "Intel Core i7-8700K");
        assert_eq!(clean_cpu_name("AMD Ryzen 7 7800X3D 8-Core Processor"), "AMD Ryzen 7 7800X3D 8-Core");
    }
}
