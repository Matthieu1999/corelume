//! Per-program GPU use from the Windows "GPU Engine" and "GPU Process Memory" counters, the
//! source Task Manager uses. No admin needed, and any GPU vendor.

use serde::Serialize;
use std::collections::HashMap;
use std::ptr::null_mut;
use windows_sys::Win32::System::Performance::{
    PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA, PdhAddEnglishCounterW,
    PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW,
};

/// Load of each kind of engine, in %.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct Engines {
    pub d3: f32,
    pub compute: f32,
    pub copy: f32,
    pub encode: f32,
    pub decode: f32,
}

impl Engines {
    /// The field for a counter's engine type ("3D", "VideoDecode", "Compute_0"…); None for the
    /// kinds the page does not show (overlay, security, optical flow…).
    fn field(&mut self, kind: &str) -> Option<&mut f32> {
        match kind.to_ascii_lowercase().as_str() {
            "3d" => Some(&mut self.d3),
            "copy" => Some(&mut self.copy),
            "videoencode" => Some(&mut self.encode),
            "videodecode" => Some(&mut self.decode),
            k if k.starts_with("compute") || k == "cuda" => Some(&mut self.compute),
            _ => None,
        }
    }
}

/// One process on the graphics card: pid, engine loads, dedicated video memory in bytes.
pub type ProcUse = (u32, Engines, u64);

pub struct GpuUse {
    query: PDH_HQUERY,
    engines: PDH_HCOUNTER,
    memory: PDH_HCOUNTER,
}

// PDH handles are plain process-wide handles; the sampler thread owns this.
unsafe impl Send for GpuUse {}

impl Drop for GpuUse {
    fn drop(&mut self) {
        unsafe { PdhCloseQuery(self.query) };
    }
}

pub(crate) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

impl GpuUse {
    pub fn new() -> Option<Self> {
        let mut query = null_mut();
        if unsafe { PdhOpenQueryW(std::ptr::null(), 0, &mut query) } != 0 {
            return None;
        }
        // Built before the counters, so Drop closes the query if one of them fails.
        let mut gpu = Self { query, engines: null_mut(), memory: null_mut() };
        let ok = unsafe {
            PdhAddEnglishCounterW(query, wide(r"\GPU Engine(*)\Utilization Percentage").as_ptr(), 0, &mut gpu.engines) == 0
                && PdhAddEnglishCounterW(query, wide(r"\GPU Process Memory(*)\Dedicated Usage").as_ptr(), 0, &mut gpu.memory) == 0
        };
        if !ok {
            return None;
        }
        // Utilization is a rate: it needs a first sample to diff against.
        unsafe { PdhCollectQueryData(query) };
        Some(gpu)
    }

    /// Each process on the graphics card, the card's own engine loads, and its busiest engine
    /// of any kind: Task Manager's GPU %.
    pub fn read(&mut self) -> Option<(Vec<ProcUse>, Engines, f32)> {
        if unsafe { PdhCollectQueryData(self.query) } != 0 {
            return None;
        }
        Some(aggregate(&values(self.engines)?, &values(self.memory)?))
    }
}

/// Every instance of a wildcard counter, as (instance name, value).
pub(crate) fn values(counter: PDH_HCOUNTER) -> Option<Vec<(String, f64)>> {
    // Instances come and go with processes: retry if the list grew between the two calls.
    for _ in 0..3 {
        let (mut size, mut count) = (0u32, 0u32);
        let status = unsafe { PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut size, &mut count, null_mut()) };
        if status != PDH_MORE_DATA {
            return (status == 0).then(Vec::new);
        }
        // u64 storage keeps the items 8-byte aligned; their names point into the same buffer.
        let mut buf = vec![0u64; (size as usize).div_ceil(8)];
        let items = buf.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>();
        let status = unsafe { PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut size, &mut count, items) };
        if status == PDH_MORE_DATA {
            continue;
        }
        if status != 0 {
            return None;
        }
        let items = unsafe { std::slice::from_raw_parts(items, count as usize) };
        return Some(
            items
                .iter()
                // 0 = valid, 1 = new data; anything else is a value not to show.
                .filter(|i| i.FmtValue.CStatus <= 1 && !i.szName.is_null())
                .map(|i| (unsafe { wide_str(i.szName) }, unsafe { i.FmtValue.Anonymous.doubleValue }))
                .collect(),
        );
    }
    None
}

/// A NUL-terminated UTF-16 string PDH wrote into its own buffer.
unsafe fn wide_str(p: *const u16) -> String {
    let mut n = 0;
    while unsafe { *p.add(n) } != 0 {
        n += 1;
    }
    String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(p, n) })
}

/// "pid_33508_luid_0x00000000_0x00015597_phys_0_eng_2_engtype_VideoDecode"
/// → (33508, "0x00000000_0x00015597", "0_eng_2", "VideoDecode"). Memory instances end after phys.
fn parse(name: &str) -> Option<(u32, &str, &str, &str)> {
    let (pid, rest) = name.strip_prefix("pid_")?.split_once("_luid_")?;
    let (luid, rest) = rest.split_once("_phys_")?;
    let (engine, kind) = rest.split_once("_engtype_").unwrap_or((rest, ""));
    Some((pid.parse().ok()?, luid, engine, kind))
}

/// Keeps the adapter holding the most dedicated memory, the graphics card rather than an
/// integrated GPU or a virtual display adapter.
// shortcut: with two graphics cards this may pick another one than NVML's first; match the
// adapter LUID through DXGI before supporting several cards.
fn aggregate(engines: &[(String, f64)], memory: &[(String, f64)]) -> (Vec<ProcUse>, Engines, f32) {
    let mut by_luid: HashMap<&str, f64> = HashMap::new();
    for (name, v) in memory {
        if let Some((_, luid, _, _)) = parse(name) {
            *by_luid.entry(luid).or_default() += v;
        }
    }
    let Some(card) = by_luid.into_iter().max_by(|a, b| a.1.total_cmp(&b.1)).map(|(luid, _)| luid) else {
        return (Vec::new(), Engines::default(), 0.0);
    };
    let mut per_pid: HashMap<u32, (Engines, u64)> = HashMap::new();
    // An engine's load is the sum over the processes using it; a kind's load is its busiest engine.
    let mut per_engine: HashMap<&str, (&str, f64)> = HashMap::new();
    for (name, v) in engines {
        let Some((pid, luid, engine, kind)) = parse(name) else { continue };
        if luid != card {
            continue;
        }
        // Every engine counts for the busiest one, the kinds the page does not show too.
        per_engine.entry(engine).or_insert((kind, 0.0)).1 += v;
        if let Some(field) = per_pid.entry(pid).or_default().0.field(kind) {
            *field = field.max(*v as f32);
        }
    }
    let busiest = per_engine.values().map(|e| e.1.min(100.0) as f32).fold(0.0, f32::max);
    let mut total = Engines::default();
    for (kind, sum) in per_engine.into_values() {
        if let Some(field) = total.field(kind) {
            *field = field.max(sum.min(100.0) as f32);
        }
    }
    for (name, v) in memory {
        if let Some((pid, ..)) = parse(name).filter(|p| p.1 == card) {
            per_pid.entry(pid).or_default().1 += *v as u64;
        }
    }
    (per_pid.into_iter().map(|(pid, (e, mem))| (pid, e, mem)).collect(), total, busiest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instance_names_split_into_pid_adapter_engine_and_kind() {
        assert_eq!(
            parse("pid_33508_luid_0x00000000_0x00015597_phys_0_eng_2_engtype_VideoDecode"),
            Some((33508, "0x00000000_0x00015597", "0_eng_2", "VideoDecode"))
        );
        assert_eq!(parse("pid_2480_luid_0x00000000_0x00015597_phys_0"), Some((2480, "0x00000000_0x00015597", "0", "")));
        assert_eq!(parse("_Total"), None);
        assert_eq!(parse("pid_x_luid_1_phys_0"), None);
    }

    #[test]
    fn keeps_the_card_with_the_most_memory_and_sums_each_engine() {
        let s = |n: &str, v: f64| (n.to_string(), v);
        let card = "luid_0x0_0x1_phys_0";
        let igpu = "luid_0x0_0x2_phys_0";
        let engines = [
            s(&format!("pid_10_{card}_eng_0_engtype_3D"), 30.0),
            s(&format!("pid_11_{card}_eng_0_engtype_3D"), 20.0),
            s(&format!("pid_11_{card}_eng_2_engtype_VideoDecode"), 18.0),
            s(&format!("pid_11_{card}_eng_9_engtype_Security"), 30.0),
            s(&format!("pid_10_{card}_eng_9_engtype_Security"), 25.0),
            s(&format!("pid_12_{igpu}_eng_0_engtype_3D"), 90.0),
        ];
        let memory = [s(&format!("pid_10_{card}"), 3e9), s(&format!("pid_11_{card}"), 4e8), s(&format!("pid_12_{igpu}"), 1e6)];
        let (mut procs, total, busiest) = aggregate(&engines, &memory);
        procs.sort_by_key(|p| p.0);
        assert_eq!(total, Engines { d3: 50.0, decode: 18.0, ..Engines::default() });
        assert_eq!(busiest, 55.0, "the security engine is the busiest, though the page does not show it");
        assert_eq!(procs.len(), 2, "the integrated GPU's process is left out");
        assert_eq!((procs[0].0, procs[0].1.d3, procs[0].2), (10, 30.0, 3_000_000_000));
        assert_eq!((procs[1].0, procs[1].1.decode), (11, 18.0));
        assert_eq!(aggregate(&engines, &[]).0.len(), 0);
    }
}
