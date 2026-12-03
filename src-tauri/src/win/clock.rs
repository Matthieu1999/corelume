//! Effective CPU clock and CPU load, as Task Manager computes them: nominal frequency ×
//! % processor performance, and % processor utility, which counts work done above the base
//! clock, so a busy CPU in turbo reads higher than its busy time alone.

use super::gpu_use::values;
use std::ptr::null_mut;
use windows_sys::Win32::System::Performance::{
    PDH_FMT_COUNTERVALUE, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PdhAddEnglishCounterW,
    PdhCollectQueryData, PdhGetFormattedCounterValue, PdhOpenQueryW,
};

pub struct Clock {
    query: PDH_HQUERY,
    nominal: PDH_HCOUNTER,
    performance: PDH_HCOUNTER,
    /// Every logical processor's "% Processor Utility"; absent before Windows 8.
    utility: Option<PDH_HCOUNTER>,
}

// PDH handles are plain process-wide handles; the sampler thread owns this.
unsafe impl Send for Clock {}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

impl Clock {
    pub fn new() -> Option<Self> {
        let (mut query, mut nominal, mut performance) = (null_mut(), null_mut(), null_mut());
        unsafe {
            if PdhOpenQueryW(std::ptr::null(), 0, &mut query) != 0
                || PdhAddEnglishCounterW(query, wide(r"\Processor Information(_Total)\Processor Frequency").as_ptr(), 0, &mut nominal) != 0
                || PdhAddEnglishCounterW(query, wide(r"\Processor Information(_Total)\% Processor Performance").as_ptr(), 0, &mut performance) != 0
            {
                return None;
            }
            let mut utility = null_mut();
            let utility = (PdhAddEnglishCounterW(query, wide(r"\Processor Information(*)\% Processor Utility").as_ptr(), 0, &mut utility) == 0).then_some(utility);
            // Both "%" counters are rates: they need a first sample to diff against.
            PdhCollectQueryData(query);
            Some(Self { query, nominal, performance, utility })
        }
    }

    /// The clock in GHz, and the load in % of the whole CPU and of each logical processor.
    pub fn read(&mut self) -> (Option<f32>, Option<(f32, Vec<f32>)>) {
        if unsafe { PdhCollectQueryData(self.query) } != 0 {
            return (None, None);
        }
        (self.ghz(), self.utility.and_then(values).and_then(|v| loads(&v)))
    }

    fn ghz(&self) -> Option<f32> {
        let read = |counter: PDH_HCOUNTER| {
            let mut v: PDH_FMT_COUNTERVALUE = unsafe { std::mem::zeroed() };
            let ok = unsafe { PdhGetFormattedCounterValue(counter, PDH_FMT_DOUBLE, std::ptr::null_mut(), &mut v) } == 0;
            (ok && v.CStatus == 0).then(|| unsafe { v.Anonymous.doubleValue })
        };
        Some((read(self.nominal)? * read(self.performance)? / 100.0 / 1000.0) as f32)
    }
}

/// Utility instances ("0,3", "0,_Total", "_Total") → the whole CPU, then each logical processor
/// in order. Each is capped at 100, as Task Manager does.
fn loads(items: &[(String, f64)]) -> Option<(f32, Vec<f32>)> {
    let pct = |v: f64| v.clamp(0.0, 100.0) as f32;
    let total = items.iter().find(|(name, _)| name.eq_ignore_ascii_case("_Total"))?.1;
    let mut threads: Vec<((u32, u32), f32)> = items
        .iter()
        .filter_map(|(name, v)| {
            let (group, n) = name.split_once(',')?;
            Some(((group.parse().ok()?, n.parse().ok()?), pct(*v)))
        })
        .collect();
    threads.sort_by_key(|t| t.0);
    Some((pct(total), threads.into_iter().map(|t| t.1).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_threads_by_number_and_caps_turbo_at_100() {
        let s = |n: &str, v: f64| (n.to_string(), v);
        let items = [s("0,10", 5.0), s("0,_Total", 40.0), s("0,2", 130.0), s("_Total", 41.0), s("0,0", 20.0)];
        assert_eq!(loads(&items), Some((41.0, vec![20.0, 100.0, 5.0])));
        assert_eq!(loads(&items[..2]), None, "no total, no load");
    }
}
