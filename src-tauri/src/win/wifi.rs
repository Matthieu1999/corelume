//! The Wi-Fi connection: signal, band, link speed and network name, from the WLAN service.
//! Since Windows 11 24H2, desktop apps get these only while "Let desktop apps access your
//! location" is on; without it Windows refuses the call, and the widget says so.

use serde::Serialize;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, HANDLE};
use windows_sys::Win32::NetworkManagement::WiFi::{
    WLAN_BSS_LIST, WLAN_CONNECTION_ATTRIBUTES, WLAN_INTERFACE_INFO_LIST, WlanCloseHandle, WlanEnumInterfaces, WlanFreeMemory,
    WlanGetNetworkBssList, WlanOpenHandle, WlanQueryInterface, wlan_interface_state_connected, wlan_intf_opcode_current_connection,
};

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Wifi {
    pub ssid: String,
    /// Windows' signal quality, 0 to 100.
    pub signal: u32,
    /// "2.4 GHz", "5 GHz" or "6 GHz"; None when the access point is not in the scan list.
    pub band: Option<&'static str>,
    /// Link rates in Mbit/s.
    pub rx_mbps: u32,
    pub tx_mbps: u32,
}

/// What the Wi-Fi widget shows: the connection, none, or why Windows did not say.
#[derive(Serialize, Clone, Debug, Default)]
pub struct WifiState {
    pub link: Option<Wifi>,
    pub error: Option<String>,
}

pub fn read() -> WifiState {
    let (mut version, mut handle) = (0, null_mut());
    // SAFETY: out-pointers to locals. No WLAN service (a PC without Wi-Fi): nothing to show.
    if unsafe { WlanOpenHandle(2, null(), &mut version, &mut handle) } != 0 {
        return WifiState::default();
    }
    let state = connected(handle);
    unsafe { WlanCloseHandle(handle, null()) };
    state
}

fn connected(handle: HANDLE) -> WifiState {
    let mut list: *mut WLAN_INTERFACE_INFO_LIST = null_mut();
    if unsafe { WlanEnumInterfaces(handle, null(), &mut list) } != 0 {
        return WifiState::default();
    }
    // SAFETY: Windows filled the list with dwNumberOfItems entries; it is freed below.
    let items = unsafe { std::slice::from_raw_parts((*list).InterfaceInfo.as_ptr(), (*list).dwNumberOfItems as usize) };
    let mut state = WifiState::default();
    for item in items.iter().filter(|i| i.isState == wlan_interface_state_connected) {
        let (mut size, mut data) = (0, null_mut());
        let rc = unsafe { WlanQueryInterface(handle, &item.InterfaceGuid, wlan_intf_opcode_current_connection, null(), &mut size, &mut data, null_mut()) };
        if rc == ERROR_ACCESS_DENIED {
            state.error = Some("Windows shares Wi-Fi details only with apps allowed to use your location (Settings, Privacy, Location)".into());
            continue;
        }
        if rc != 0 || data.is_null() || (size as usize) < size_of::<WLAN_CONNECTION_ATTRIBUTES>() {
            continue;
        }
        // SAFETY: a WLAN_CONNECTION_ATTRIBUTES of the size checked above, freed right after.
        let a = unsafe { &*(data as *const WLAN_CONNECTION_ATTRIBUTES) }.wlanAssociationAttributes;
        let ssid = &a.dot11Ssid;
        let band = band(handle, &item.InterfaceGuid, a.dot11Ssid, a.dot11BssType, a.dot11Bssid);
        let link = Wifi {
            ssid: String::from_utf8_lossy(&ssid.ucSSID[..(ssid.uSSIDLength as usize).min(32)]).into_owned(),
            signal: a.wlanSignalQuality.min(100),
            band,
            rx_mbps: a.ulRxRate / 1000,
            tx_mbps: a.ulTxRate / 1000,
        };
        unsafe { WlanFreeMemory(data) };
        state = WifiState { link: Some(link), error: None };
        break;
    }
    unsafe { WlanFreeMemory(list.cast()) };
    state
}

/// The band of the access point in use, from its centre frequency in the last scan.
fn band(
    handle: HANDLE,
    guid: &windows_sys::core::GUID,
    ssid: windows_sys::Win32::NetworkManagement::WiFi::DOT11_SSID,
    kind: windows_sys::Win32::NetworkManagement::WiFi::DOT11_BSS_TYPE,
    bssid: [u8; 6],
) -> Option<&'static str> {
    let mut list: *mut WLAN_BSS_LIST = null_mut();
    // Security "on" or "off" both list the network; true matches the usual secured one.
    if unsafe { WlanGetNetworkBssList(handle, guid, &ssid, kind, 1, null(), &mut list) } != 0 || list.is_null() {
        return None;
    }
    // SAFETY: dwNumberOfItems entries, freed below.
    let entries = unsafe { std::slice::from_raw_parts((*list).wlanBssEntries.as_ptr(), (*list).dwNumberOfItems as usize) };
    let khz = entries.iter().find(|e| e.dot11Bssid == bssid).map(|e| e.ulChCenterFrequency);
    unsafe { WlanFreeMemory(list.cast()) };
    khz.map(band_of)
}

fn band_of(khz: u32) -> &'static str {
    match khz {
        0..3_000_000 => "2.4 GHz",
        3_000_000..5_925_000 => "5 GHz",
        _ => "6 GHz",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bands_from_the_centre_frequency() {
        assert_eq!(band_of(2_437_000), "2.4 GHz");
        assert_eq!(band_of(5_180_000), "5 GHz");
        assert_eq!(band_of(5_955_000), "6 GHz");
    }

    #[test]
    #[ignore = "reads this machine's Wi-Fi: cargo test wifi -- --ignored --nocapture"]
    fn live_wifi() {
        println!("{:?}", read());
    }
}
