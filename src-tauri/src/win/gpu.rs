//! NVIDIA GPU metrics through NVML, which ships with the NVIDIA driver. No admin needed.

use nvml_wrapper::bitmasks::device::ThrottleReasons;
use nvml_wrapper::enum_wrappers::device::{Clock, TemperatureSensor};
use nvml_wrapper::{Device, Nvml};
use nvml_wrapper_sys::bindings::nvmlMarginTemperature_t;
use serde::Serialize;

#[derive(Serialize, Clone)]
pub struct GpuSample {
    pub load: Option<u32>,
    pub temp: Option<u32>,
    /// Degrees below the card's own slowdown temperature, as the driver reports it
    /// (nvidia-smi's "T.Limit"). Recent drivers only.
    pub temp_margin: Option<i32>,
    pub vram_used: Option<u64>,
    pub power_w: Option<f32>,
    pub power_limit_w: Option<f32>,
    pub clock_mhz: Option<u32>,
    pub mem_clock_mhz: Option<u32>,
    pub fan: Option<u32>,
    /// Performance state, 0 (full speed) to 15 (lowest).
    pub pstate: Option<u32>,
    /// Video encoder (NVENC) and decoder load in %.
    pub encoder: Option<u32>,
    pub decoder: Option<u32>,
    /// Current PCIe link, e.g. "Gen 4 ×16"; it drops at idle to save power.
    pub pcie: Option<String>,
    /// Why clocks are held below their maximum right now, in plain words.
    pub held_by: Vec<&'static str>,
}

/// What does not change while the driver stays loaded.
#[derive(Serialize, Clone)]
pub struct GpuRated {
    pub driver: Option<String>,
    pub max_clock_mhz: Option<u32>,
    pub max_mem_clock_mhz: Option<u32>,
    pub default_power_limit_w: Option<f32>,
    /// The range the power limit can be set to, in the driver or a maker's app.
    pub power_limit_min_w: Option<f32>,
    pub power_limit_max_w: Option<f32>,
    pub pcie_max: Option<String>,
}

pub struct Gpu {
    nvml: Nvml,
}

/// NVML_STRUCT_VERSION(MarginTemperature, 1): the struct size with the version in bits 31:24.
const MARGIN_V1: u32 = size_of::<nvmlMarginTemperature_t>() as u32 | 1 << 24;

/// The one NVML call nvml-wrapper does not wrap. None on drivers without it, or for a value
/// no card would report.
fn margin(nvml: &Nvml, device: &Device) -> Option<i32> {
    let get = nvml.lib().nvmlDeviceGetMarginTemperature.as_ref().ok()?;
    let mut m = nvmlMarginTemperature_t { version: MARGIN_V1, marginTemperature: 0 };
    // SAFETY: a live device handle and a struct of the version we declare.
    let ok = unsafe { get(device.handle(), &mut m) } == 0;
    (ok && (-50..=150).contains(&m.marginTemperature)).then_some(m.marginTemperature)
}

fn pcie(generation: Option<u32>, width: Option<u32>) -> Option<String> {
    Some(format!("Gen {} ×{}", generation?, width?))
}

/// Idle and display clocks are normal operation, so they are not listed.
fn held_by(reasons: ThrottleReasons) -> Vec<&'static str> {
    [
        (ThrottleReasons::SW_POWER_CAP, "power limit"),
        (ThrottleReasons::HW_POWER_BRAKE_SLOWDOWN, "power brake"),
        (ThrottleReasons::SW_THERMAL_SLOWDOWN, "heat"),
        (ThrottleReasons::HW_THERMAL_SLOWDOWN, "heat (hardware)"),
        (ThrottleReasons::HW_SLOWDOWN, "hardware slowdown"),
        (ThrottleReasons::APPLICATIONS_CLOCKS_SETTING, "clock setting"),
        (ThrottleReasons::SYNC_BOOST, "sync boost"),
    ]
    .into_iter()
    .filter(|(flag, _)| reasons.contains(*flag))
    .map(|(_, name)| name)
    .collect()
}

impl Gpu {
    /// Returns the GPU, its name, VRAM size and rated values, or a sentence saying why there is none.
    // shortcut: first NVIDIA GPU only; other vendors get the generic Windows GPU counters in v1.1.
    pub fn open() -> Result<(Self, String, u64, GpuRated), String> {
        let path = super::paths::system32().join("nvml.dll");
        let nvml = Nvml::builder()
            .lib_path(path.as_os_str())
            .init()
            .map_err(|_| "No NVIDIA GPU found".to_string())?;
        let device = nvml.device_by_index(0).map_err(|_| "No NVIDIA GPU found".to_string())?;
        let name = device.name().unwrap_or_else(|_| "NVIDIA GPU".into());
        let vram = device.memory_info().map(|m| m.total).unwrap_or(0);
        let rated = GpuRated {
            driver: nvml.sys_driver_version().ok(),
            max_clock_mhz: device.max_clock_info(Clock::Graphics).ok(),
            max_mem_clock_mhz: device.max_clock_info(Clock::Memory).ok(),
            default_power_limit_w: device.power_management_limit_default().ok().map(|mw| mw as f32 / 1000.0),
            power_limit_min_w: device.power_management_limit_constraints().ok().map(|c| c.min_limit as f32 / 1000.0),
            power_limit_max_w: device.power_management_limit_constraints().ok().map(|c| c.max_limit as f32 / 1000.0),
            pcie_max: pcie(device.max_pcie_link_gen().ok(), device.max_pcie_link_width().ok()),
        };
        drop(device);
        Ok((Self { nvml }, name, vram, rated))
    }

    pub fn read(&self) -> Option<GpuSample> {
        let d = self.nvml.device_by_index(0).ok()?;
        Some(GpuSample {
            load: d.utilization_rates().ok().map(|u| u.gpu),
            temp: d.temperature(TemperatureSensor::Gpu).ok(),
            temp_margin: margin(&self.nvml, &d),
            vram_used: d.memory_info().ok().map(|m| m.used),
            power_w: d.power_usage().ok().map(|mw| mw as f32 / 1000.0),
            power_limit_w: d.enforced_power_limit().ok().map(|mw| mw as f32 / 1000.0),
            clock_mhz: d.clock_info(Clock::Graphics).ok(),
            mem_clock_mhz: d.clock_info(Clock::Memory).ok(),
            fan: d.fan_speed(0).ok(),
            pstate: d.performance_state().ok().map(|p| p.as_c()).filter(|&p| p <= 15),
            encoder: d.encoder_utilization().ok().map(|u| u.utilization),
            decoder: d.decoder_utilization().ok().map(|u| u.utilization),
            pcie: pcie(d.current_pcie_link_gen().ok(), d.current_pcie_link_width().ok()),
            held_by: d.current_throttle_reasons().map(held_by).unwrap_or_default(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_only_the_reasons_that_matter() {
        assert!(held_by(ThrottleReasons::GPU_IDLE | ThrottleReasons::DISPLAY_CLOCK_SETTING).is_empty());
        assert_eq!(held_by(ThrottleReasons::SW_POWER_CAP | ThrottleReasons::GPU_IDLE), ["power limit"]);
        assert_eq!(pcie(Some(4), Some(16)).as_deref(), Some("Gen 4 ×16"));
        assert_eq!(pcie(Some(4), None), None);
    }
}
