//! The battery of a laptop, and when Windows started. No admin needed.

use serde::Serialize;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use windows_sys::Win32::System::Power::{CallNtPowerInformation, GetSystemPowerStatus, SYSTEM_BATTERY_STATE, SYSTEM_POWER_STATUS, SystemBatteryState};
use windows_sys::Win32::System::SystemInformation::GetTickCount64;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Battery {
    /// Charge in %.
    pub percent: u8,
    pub plugged: bool,
    pub charging: bool,
    /// Watts flowing in (charging) or out (on battery); None when the battery does not say.
    pub watts: Option<f32>,
    /// Seconds left on battery, or to full while charging; None when Windows has no estimate.
    pub secs: Option<u32>,
}

/// None on a PC without a battery, and while Windows cannot read it.
pub fn battery() -> Option<Battery> {
    let mut status = SYSTEM_POWER_STATUS::default();
    // SAFETY: a struct of the size the call fills.
    if unsafe { GetSystemPowerStatus(&mut status) } == 0 {
        return None;
    }
    let mut state = SYSTEM_BATTERY_STATE::default();
    let size = size_of::<SYSTEM_BATTERY_STATE>() as u32;
    // SAFETY: no input; the output is a struct of the size given.
    let state = (unsafe { CallNtPowerInformation(SystemBatteryState, std::ptr::null(), 0, (&raw mut state).cast(), size) } == 0).then_some(state);
    from_status(&status, state.as_ref())
}

/// Bit 128 of BatteryFlag: no system battery. 255 in BatteryLifePercent: unknown charge.
fn from_status(status: &SYSTEM_POWER_STATUS, state: Option<&SYSTEM_BATTERY_STATE>) -> Option<Battery> {
    if status.BatteryFlag & 128 != 0 || status.BatteryFlag == 255 || status.BatteryLifePercent > 100 {
        return None;
    }
    let plugged = status.ACLineStatus == 1;
    let charging = status.BatteryFlag & 8 != 0 || state.is_some_and(|s| s.Charging);
    // The rate is a signed mW value in an unsigned field; some batteries report 0 or a relative
    // unit (0x80000000) instead.
    let rate = state.map(|s| s.Rate as i32).filter(|&r| r != 0 && r != i32::MIN);
    let watts = rate.map(|r| r.unsigned_abs() as f32 / 1000.0);
    let to_full = state.zip(rate).filter(|(s, r)| charging && *r > 0 && s.MaxCapacity > s.RemainingCapacity).map(|(s, r)| {
        ((s.MaxCapacity - s.RemainingCapacity) as u64 * 3600 / r as u64) as u32
    });
    // u32::MAX means "unknown" for BatteryLifeTime.
    let left = (!plugged && status.BatteryLifeTime != u32::MAX).then_some(status.BatteryLifeTime);
    Some(Battery { percent: status.BatteryLifePercent, plugged, charging, watts, secs: if plugged { to_full } else { left } })
}

/// When Windows started, in ms since 1970. Like Task Manager's "Up time", it counts time asleep.
pub fn booted_ms() -> Option<u64> {
    // SAFETY: no arguments.
    let up = Duration::from_millis(unsafe { GetTickCount64() });
    SystemTime::now().checked_sub(up)?.duration_since(UNIX_EPOCH).ok().map(|d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(ac: u8, flag: u8, percent: u8, life: u32) -> SYSTEM_POWER_STATUS {
        SYSTEM_POWER_STATUS { ACLineStatus: ac, BatteryFlag: flag, BatteryLifePercent: percent, BatteryLifeTime: life, ..Default::default() }
    }

    #[test]
    fn desktops_have_no_battery() {
        assert_eq!(from_status(&status(1, 128, 255, u32::MAX), None), None);
        assert_eq!(from_status(&status(1, 255, 255, u32::MAX), None), None);
    }

    #[test]
    fn time_left_on_battery_and_to_full_while_charging() {
        let on_battery = from_status(&status(0, 0, 64, 7800), None).unwrap();
        assert_eq!((on_battery.percent, on_battery.plugged, on_battery.secs), (64, false, Some(7800)));
        let state = SYSTEM_BATTERY_STATE { Charging: true, MaxCapacity: 50_000, RemainingCapacity: 30_000, Rate: 20_000, ..Default::default() };
        let charging = from_status(&status(1, 8, 60, u32::MAX), Some(&state)).unwrap();
        assert_eq!((charging.charging, charging.watts, charging.secs), (true, Some(20.0), Some(3600)));
        // Discharging: a negative rate, read as watts out.
        let state = SYSTEM_BATTERY_STATE { Discharging: true, Rate: (-11_000i32) as u32, ..Default::default() };
        assert_eq!(from_status(&status(0, 0, 64, u32::MAX), Some(&state)).unwrap().watts, Some(11.0));
    }
}
