//! Physical drives for the Disks page. What each drive is (model, bus, size, Windows' health
//! words) comes from its storage driver, asked without read or write access, so no admin is
//! needed. How busy each one is comes from the PhysicalDisk counters, Task Manager's source.
//! What each program reads from and writes to the drives needs admin.

use super::gpu_use::{values, wide};
use serde::Serialize;
use std::collections::HashMap;
use std::ptr::{null, null_mut};
use windows_sys::Wdk::System::SystemInformation::NtQuerySystemInformation;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING};
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::{
    DISK_GEOMETRY_EX, DiskHealthHealthy, DiskHealthUnhealthy, DiskHealthWarning, IOCTL_DISK_GET_DRIVE_GEOMETRY_EX,
    IOCTL_STORAGE_PREDICT_FAILURE, IOCTL_STORAGE_QUERY_PROPERTY, PropertyStandardQuery, STORAGE_DEVICE_DESCRIPTOR,
    STORAGE_DEVICE_MANAGEMENT_STATUS, STORAGE_PREDICT_FAILURE, STORAGE_PROPERTY_QUERY, StorageDeviceManagementStatus,
    StorageDeviceProperty,
};
use windows_sys::Win32::System::Performance::{PDH_HCOUNTER, PDH_HQUERY, PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhOpenQueryW};

/// One drive over the last second.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct DriveSample {
    /// Windows' disk number, as Disk Management shows it.
    pub disk: u32,
    /// Its volumes: "C:", "D:".
    pub mounts: Vec<String>,
    /// Share of the second the drive was working, in %.
    pub active: f32,
    /// Average time a read or write took, in ms.
    pub response_ms: f32,
    /// Bytes per second.
    pub read: u64,
    pub write: u64,
    pub queue: f32,
}

/// What a drive is. It changes only when a drive is plugged in or its health changes.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct DriveInfo {
    pub disk: u32,
    pub model: String,
    /// "NVMe", "SATA", "USB"… or "" when the driver does not say.
    pub bus: &'static str,
    pub size: u64,
    /// Windows' words: "Healthy", "Warning", "Unhealthy"; "" when the drive does not tell.
    pub health: &'static str,
}

const COUNTERS: [&str; 5] = [
    r"\PhysicalDisk(*)\% Idle Time",
    r"\PhysicalDisk(*)\Avg. Disk sec/Transfer",
    r"\PhysicalDisk(*)\Disk Read Bytes/sec",
    r"\PhysicalDisk(*)\Disk Write Bytes/sec",
    r"\PhysicalDisk(*)\Current Disk Queue Length",
];

/// Five counters for every drive: cheap enough to read every second, so the page opens with
/// each drive's last 2 minutes.
pub struct Activity {
    query: PDH_HQUERY,
    counters: Vec<PDH_HCOUNTER>,
}

// PDH handles are plain process-wide handles; the sampler thread owns this.
unsafe impl Send for Activity {}

impl Drop for Activity {
    fn drop(&mut self) {
        unsafe { PdhCloseQuery(self.query) };
    }
}

impl Activity {
    pub fn new() -> Option<Self> {
        let mut query = null_mut();
        if unsafe { PdhOpenQueryW(null(), 0, &mut query) } != 0 {
            return None;
        }
        // Built before the counters, so Drop closes the query if one of them fails.
        let mut a = Self { query, counters: Vec::new() };
        for path in COUNTERS {
            let mut counter = null_mut();
            if unsafe { PdhAddEnglishCounterW(query, wide(path).as_ptr(), 0, &mut counter) } != 0 {
                return None;
            }
            a.counters.push(counter);
        }
        // Rates need a first sample to diff against.
        unsafe { PdhCollectQueryData(query) };
        Some(a)
    }

    pub fn read(&mut self) -> Vec<DriveSample> {
        if unsafe { PdhCollectQueryData(self.query) } != 0 {
            return Vec::new();
        }
        let read: Option<Vec<_>> = self.counters.iter().map(|&c| values(c)).collect();
        read.map_or_else(Vec::new, |v| drives(&v))
    }
}

/// "1 D: E:" → (1, ["D:", "E:"]); "_Total" → None.
fn instance(name: &str) -> Option<(u32, Vec<String>)> {
    let mut words = name.split_whitespace();
    let disk = words.next()?.parse().ok()?;
    Some((disk, words.map(str::to_string).collect()))
}

/// One sample per drive from the five counters' instances, by disk number.
fn drives(counters: &[Vec<(String, f64)>]) -> Vec<DriveSample> {
    let mut out: Vec<DriveSample> = Vec::new();
    for (k, list) in counters.iter().enumerate() {
        for (name, v) in list {
            let Some((disk, mounts)) = instance(name) else { continue };
            let d = match out.iter().position(|d| d.disk == disk) {
                Some(i) => &mut out[i],
                None => {
                    out.push(DriveSample { disk, mounts, active: 0.0, response_ms: 0.0, read: 0, write: 0, queue: 0.0 });
                    out.last_mut().unwrap()
                }
            };
            let v = v.max(0.0);
            match k {
                0 => d.active = (100.0 - v).clamp(0.0, 100.0) as f32,
                1 => d.response_ms = (v * 1000.0) as f32,
                2 => d.read = v as u64,
                3 => d.write = v as u64,
                _ => d.queue = v as f32,
            }
        }
    }
    out.sort_by_key(|d| d.disk);
    out
}

/// Model, bus, size and health of each disk number; a drive that cannot be opened is skipped.
pub fn info(disks: &[u32]) -> Vec<DriveInfo> {
    disks.iter().filter_map(|&disk| drive_info(disk)).collect()
}

fn drive_info(disk: u32) -> Option<DriveInfo> {
    let path = wide(&format!(r"\\.\PhysicalDrive{disk}"));
    // No access rights asked: enough for these queries, and no admin needed.
    let h = unsafe { CreateFileW(path.as_ptr(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE, null(), OPEN_EXISTING, 0, null_mut()) };
    if h == INVALID_HANDLE_VALUE {
        return None;
    }
    let mut desc = vec![0u64; 128]; // 1 KB, u64 for the descriptor's alignment
    let got = property(h, StorageDeviceProperty, &mut desc);
    let (model, bus) = if got > 0 { describe(&bytes(&desc)[..got]) } else { (String::new(), "") };
    let mut geo: DISK_GEOMETRY_EX = unsafe { std::mem::zeroed() };
    let size = if ioctl(h, IOCTL_DISK_GET_DRIVE_GEOMETRY_EX, null(), 0, (&raw mut geo).cast(), size_of::<DISK_GEOMETRY_EX>()) {
        geo.DiskSize.max(0) as u64
    } else {
        0
    };
    let health = health(h);
    unsafe { CloseHandle(h) };
    Some(DriveInfo { disk, model, bus, size, health })
}

/// Windows' own health status for the drive; drives that do not report it fall back to the
/// drive's failure prediction (SMART), which only knows Healthy or Warning.
fn health(h: HANDLE) -> &'static str {
    let mut status = vec![0u64; size_of::<STORAGE_DEVICE_MANAGEMENT_STATUS>().div_ceil(8)];
    if property(h, StorageDeviceManagementStatus, &mut status) >= 12 {
        let s = unsafe { &*status.as_ptr().cast::<STORAGE_DEVICE_MANAGEMENT_STATUS>() };
        let words = [(DiskHealthHealthy, "Healthy"), (DiskHealthWarning, "Warning"), (DiskHealthUnhealthy, "Unhealthy")];
        if let Some((_, word)) = words.iter().find(|(h, _)| *h == s.Health) {
            return word;
        }
    }
    let mut p: STORAGE_PREDICT_FAILURE = unsafe { std::mem::zeroed() };
    if ioctl(h, IOCTL_STORAGE_PREDICT_FAILURE, null(), 0, (&raw mut p).cast(), size_of::<STORAGE_PREDICT_FAILURE>()) {
        return if p.PredictFailure != 0 { "Warning" } else { "Healthy" };
    }
    ""
}

/// A storage property into `out`; returns the bytes written, 0 on failure.
fn property(h: HANDLE, id: i32, out: &mut [u64]) -> usize {
    let q = STORAGE_PROPERTY_QUERY { PropertyId: id, QueryType: PropertyStandardQuery, AdditionalParameters: [0] };
    let mut got = 0u32;
    let size = out.len() * 8;
    let ok = unsafe {
        DeviceIoControl(h, IOCTL_STORAGE_QUERY_PROPERTY, (&raw const q).cast(), size_of::<STORAGE_PROPERTY_QUERY>() as u32, out.as_mut_ptr().cast(), size as u32, &mut got, null_mut())
    } != 0;
    if ok { (got as usize).min(size) } else { 0 }
}

fn ioctl(h: HANDLE, code: u32, input: *const core::ffi::c_void, in_size: usize, out: *mut core::ffi::c_void, out_size: usize) -> bool {
    let mut got = 0u32;
    unsafe { DeviceIoControl(h, code, input, in_size as u32, out, out_size as u32, &mut got, null_mut()) != 0 }
}

fn bytes(words: &[u64]) -> &[u8] {
    unsafe { std::slice::from_raw_parts(words.as_ptr().cast(), words.len() * 8) }
}

/// Model and bus from a STORAGE_DEVICE_DESCRIPTOR. Its strings sit at offsets inside the
/// returned bytes; an offset past them or a missing NUL reads as an empty string.
fn describe(raw: &[u8]) -> (String, &'static str) {
    if raw.len() < size_of::<STORAGE_DEVICE_DESCRIPTOR>() {
        return (String::new(), "");
    }
    let d = unsafe { raw.as_ptr().cast::<STORAGE_DEVICE_DESCRIPTOR>().read_unaligned() };
    let text = |at: u32| -> String {
        let at = at as usize;
        if at == 0 || at >= raw.len() {
            return String::new();
        }
        let s = &raw[at..];
        let end = s.iter().position(|&b| b == 0).unwrap_or(0);
        String::from_utf8_lossy(&s[..end]).trim().to_string()
    };
    let vendor = text(d.VendorIdOffset);
    let product = text(d.ProductIdOffset);
    // Drivers fill the vendor with the protocol ("NVMe", "ATA") when the drive gives none.
    let generic = ["", "NVMe", "ATA"].contains(&vendor.as_str()) || product.starts_with(&vendor);
    let model = if generic { product } else { format!("{vendor} {product}") };
    (model, bus_name(d.BusType))
}

/// SystemFullProcessInformation: every process with its threads and an extension that holds
/// the bytes it read from and wrote to the drives. Windows answers it only for administrators.
const FULL_PROCESS_INFORMATION: i32 = 148;
/// x64 sizes of SYSTEM_PROCESS_INFORMATION and SYSTEM_EXTENDED_THREAD_INFORMATION; the
/// extension follows the threads and starts with the disk counters.
const PROCESS_SIZE: usize = 0x100;
const THREAD_SIZE: usize = 0x88;

/// Process id → bytes read from and written to the drives since it started. Unlike the file
/// counters every program can read, these leave out pipes and files served from memory.
/// None without admin.
pub fn process_disk_bytes() -> Option<HashMap<u32, (u64, u64)>> {
    let mut buf: Vec<u64> = vec![0; 1 << 17];
    // Processes start between calls: retry with the size Windows asked for, plus room.
    for _ in 0..4 {
        let mut needed = 0u32;
        let status = unsafe { NtQuerySystemInformation(FULL_PROCESS_INFORMATION, buf.as_mut_ptr().cast(), (buf.len() * 8) as u32, &mut needed) };
        match status as u32 {
            0 => return Some(full_processes(bytes(&buf))),
            0xC000_0004 => buf = vec![0; (needed as usize).div_ceil(8) + 8192], // STATUS_INFO_LENGTH_MISMATCH
            _ => return None,
        }
    }
    None
}

/// Walks the process entries, checking every offset against the buffer.
fn full_processes(b: &[u8]) -> HashMap<u32, (u64, u64)> {
    let u32_at = |o: usize| b.get(o..o + 4).map(|s| u32::from_le_bytes(s.try_into().unwrap()));
    let u64_at = |o: usize| b.get(o..o + 8).map(|s| u64::from_le_bytes(s.try_into().unwrap()));
    let mut out = HashMap::new();
    let mut at = 0usize;
    while let (Some(next), Some(threads), Some(pid)) = (u32_at(at), u32_at(at + 4), u64_at(at + 0x50)) {
        let ext = (threads as usize).checked_mul(THREAD_SIZE).and_then(|t| (at + PROCESS_SIZE).checked_add(t));
        if let Some((Some(read), Some(written))) = ext.map(|e| (u64_at(e), u64_at(e + 8))) {
            out.insert(pid as u32, (read, written));
        }
        if next == 0 {
            break;
        }
        at += next as usize;
    }
    out
}

fn bus_name(bus: i32) -> &'static str {
    match bus {
        17 => "NVMe",
        11 => "SATA",
        3 => "ATA",
        7 => "USB",
        10 => "SAS",
        1 => "SCSI",
        8 => "RAID",
        12 | 13 => "SD",
        14 | 15 => "Virtual",
        16 => "Storage Spaces",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instances_give_the_disk_number_and_its_volumes() {
        assert_eq!(instance("1 D: E:"), Some((1, vec!["D:".into(), "E:".into()])));
        assert_eq!(instance("3"), Some((3, vec![])));
        assert_eq!(instance("_Total"), None);
    }

    #[test]
    fn counters_add_up_per_drive() {
        let s = |n: &str, v: f64| (n.to_string(), v);
        let counters = vec![
            vec![s("2 C:", 97.5), s("0 D:", 10.0), s("_Total", 50.0)],
            vec![s("2 C:", 0.0004), s("0 D:", 0.025)],
            vec![s("2 C:", 1e6), s("0 D:", 5e8)],
            vec![s("2 C:", 2e6), s("0 D:", 0.0)],
            vec![s("2 C:", 0.0), s("0 D:", 3.0)],
        ];
        let d = drives(&counters);
        assert_eq!(d.iter().map(|d| d.disk).collect::<Vec<_>>(), [0, 2]);
        assert_eq!((d[0].active, d[0].read, d[0].queue), (90.0, 500_000_000, 3.0));
        assert!((d[0].response_ms - 25.0).abs() < 0.01);
        assert_eq!((d[1].mounts.clone(), d[1].write), (vec!["C:".to_string()], 2_000_000));
        assert!((d[1].active - 2.5).abs() < 0.01);
    }

    #[test]
    fn full_process_entries_give_each_process_disk_bytes() {
        // Two entries: pid 4 with 2 threads, then pid 900 with none, the last one.
        let entry = |pid: u64, threads: u32, next: u32, read: u64, written: u64| {
            let mut e = vec![0u8; PROCESS_SIZE + threads as usize * THREAD_SIZE + 16];
            e[0..4].copy_from_slice(&next.to_le_bytes());
            e[4..8].copy_from_slice(&threads.to_le_bytes());
            e[0x50..0x58].copy_from_slice(&pid.to_le_bytes());
            let ext = PROCESS_SIZE + threads as usize * THREAD_SIZE;
            e[ext..ext + 8].copy_from_slice(&read.to_le_bytes());
            e[ext + 8..ext + 16].copy_from_slice(&written.to_le_bytes());
            e
        };
        let first = entry(4, 2, 0, 0, 0).len() as u32;
        let mut b = entry(4, 2, first, 7, 9);
        b.extend(entry(900, 0, 0, 1 << 20, 2 << 20));
        let p = full_processes(&b);
        assert_eq!((p[&4], p[&900], p.len()), ((7, 9), (1 << 20, 2 << 20), 2));
        // A thread count running past the buffer, or a cut buffer, ends the walk without reading past it.
        let mut bad = entry(5, 0, 0, 1, 1);
        bad[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(full_processes(&bad).is_empty());
        assert!(full_processes(&b[..first as usize + 10]).len() == 1);
    }

    #[test]
    fn descriptor_gives_model_and_bus() {
        let head = size_of::<STORAGE_DEVICE_DESCRIPTOR>();
        let mut raw = vec![0u8; head + 40];
        let mut d: STORAGE_DEVICE_DESCRIPTOR = unsafe { std::mem::zeroed() };
        d.ProductIdOffset = head as u32;
        d.VendorIdOffset = 0;
        d.BusType = 17;
        unsafe { raw.as_mut_ptr().cast::<STORAGE_DEVICE_DESCRIPTOR>().write_unaligned(d) };
        raw[head..head + 19].copy_from_slice(b"WD_BLACK SN850X 2TB");
        assert_eq!(describe(&raw), ("WD_BLACK SN850X 2TB".to_string(), "NVMe"));
        // A string offset past the data reads as empty instead of out of bounds.
        d.ProductIdOffset = 9999;
        unsafe { raw.as_mut_ptr().cast::<STORAGE_DEVICE_DESCRIPTOR>().write_unaligned(d) };
        assert_eq!(describe(&raw), (String::new(), "NVMe"));
        assert_eq!(describe(&raw[..4]), (String::new(), ""));
    }
}
