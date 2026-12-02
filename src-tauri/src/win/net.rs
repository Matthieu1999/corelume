//! Counters of the physical network adapters that are up, their addresses, and the open
//! connections of each process. Virtual adapters (VMware, WSL/Hyper-V, WAN miniports) and
//! filter layers are skipped: they repeat physical traffic. Nothing here sends a packet.

use serde::Serialize;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    FreeMibTable, GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_MULTICAST, GetAdaptersAddresses,
    GetExtendedTcpTable, GetIfTable2, IF_TYPE_ETHERNET_CSMACD, IF_TYPE_IEEE80211, IP_ADAPTER_ADDRESSES_LH, MIB_IF_TABLE2,
    MIB_TCP_STATE_ESTAB, MIB_TCP6TABLE_OWNER_PID, MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_ALL,
};
use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6, AF_UNSPEC};

/// One adapter's counters since it came up.
#[derive(Clone, Debug, PartialEq)]
pub struct Counter {
    pub name: String,
    pub rx: u64,
    pub tx: u64,
    /// Packets with errors or dropped, both directions.
    pub errors: u64,
    pub link_bps: u64,
    /// "Ethernet", "Wi-Fi" or "".
    pub kind: &'static str,
}

/// Interface LUID → its counters.
pub fn counters() -> HashMap<u64, Counter> {
    let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
    if unsafe { GetIfTable2(&mut table) } != 0 || table.is_null() {
        return HashMap::new();
    }
    let rows = unsafe { std::slice::from_raw_parts((*table).Table.as_ptr(), (*table).NumEntries as usize) };
    let out = rows
        .iter()
        .filter(|r| {
            let flags = r.InterfaceAndOperStatusFlags._bitfield;
            let hardware = flags & 1 != 0;
            let filter = flags & 2 != 0;
            hardware && !filter && r.OperStatus == IfOperStatusUp
        })
        .map(|r| {
            let kind = match r.Type {
                IF_TYPE_ETHERNET_CSMACD => "Ethernet",
                IF_TYPE_IEEE80211 => "Wi-Fi",
                _ => "",
            };
            let errors = r.InErrors + r.OutErrors + r.InDiscards + r.OutDiscards;
            let c = Counter { name: wide(&r.Alias), rx: r.InOctets, tx: r.OutOctets, errors, link_bps: r.ReceiveLinkSpeed.max(r.TransmitLinkSpeed), kind };
            (unsafe { r.InterfaceLuid.Value }, c)
        })
        .collect();
    unsafe { FreeMibTable(table.cast()) };
    out
}

/// Adapter details for the Network page, keyed by the same name as `counters`.
#[derive(Serialize, Clone)]
pub struct Details {
    pub name: String,
    pub description: String,
    pub mac: String,
    pub link_bps: u64,
    pub ips: Vec<String>,
    pub gateways: Vec<String>,
    pub dns: Vec<String>,
    /// Windows' IPv4 interface metric: with two connections, the lower one carries the traffic.
    pub metric: u32,
}

/// Details of the given adapters (LUIDs from `counters`).
pub fn details(luids: &[u64]) -> Vec<Details> {
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_INCLUDE_GATEWAYS;
    let mut len = 16 * 1024u32;
    let mut buf: Vec<u64> = Vec::new(); // u64 for the struct's alignment
    for _ in 0..3 {
        buf.resize((len as usize).div_ceil(8), 0);
        let rc = unsafe { GetAdaptersAddresses(AF_UNSPEC as u32, flags, std::ptr::null(), buf.as_mut_ptr().cast(), &mut len) };
        if rc == 0 {
            break;
        }
        if rc != 111 {
            // anything but ERROR_BUFFER_OVERFLOW
            return Vec::new();
        }
    }
    let mut out = Vec::new();
    let mut node = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    while !node.is_null() {
        let a = unsafe { &*node };
        if luids.contains(&unsafe { a.Luid.Value }) {
            // Three linked lists of different node types, each node holding a socket address.
            macro_rules! addresses {
                ($first:expr) => {{
                    let mut out = Vec::new();
                    let mut n = $first;
                    while !n.is_null() {
                        if let Some(s) = sockaddr(unsafe { (*n).Address.lpSockaddr }.cast()) {
                            out.push(s);
                        }
                        n = unsafe { (*n).Next };
                    }
                    out
                }};
            }
            out.push(Details {
                name: unsafe { pwstr(a.FriendlyName) },
                description: unsafe { pwstr(a.Description) },
                mac: mac(&a.PhysicalAddress[..(a.PhysicalAddressLength as usize).min(8)]),
                link_bps: a.ReceiveLinkSpeed.max(a.TransmitLinkSpeed),
                ips: addresses!(a.FirstUnicastAddress),
                gateways: addresses!(a.FirstGatewayAddress),
                dns: addresses!(a.FirstDnsServerAddress),
                metric: a.Ipv4Metric,
            });
        }
        node = a.Next;
    }
    out
}

/// IPv4 or global IPv6 text; link-local IPv6 (fe80::) is noise for a dashboard.
fn sockaddr(sa: *const u8) -> Option<String> {
    if sa.is_null() {
        return None;
    }
    let family = unsafe { (sa as *const u16).read_unaligned() };
    let bytes = |at: usize, n: usize| unsafe { std::slice::from_raw_parts(sa.add(at), n) }.to_vec();
    match family {
        f if f == AF_INET => Some(Ipv4Addr::from(<[u8; 4]>::try_from(bytes(4, 4)).ok()?).to_string()),
        f if f == AF_INET6 => {
            let ip = Ipv6Addr::from(<[u8; 16]>::try_from(bytes(8, 16)).ok()?);
            (!ip.is_unicast_link_local()).then(|| ip.to_string())
        }
        _ => None,
    }
}

/// Open TCP connections to other machines, by process id. Connections a program holds to
/// itself or to another program on this PC (loopback) are not network use and are left out.
pub fn connections() -> HashMap<u32, u32> {
    let mut rows = Vec::new();
    if let Some(buf) = tcp_table(AF_INET) {
        let t = buf.as_ptr().cast::<MIB_TCPTABLE_OWNER_PID>();
        for r in unsafe { table_rows(&buf, &raw const (*t).table, (*t).dwNumEntries) } {
            rows.push((r.dwState, IpAddr::V4(Ipv4Addr::from(r.dwRemoteAddr.to_ne_bytes())), r.dwOwningPid));
        }
    }
    if let Some(buf) = tcp_table(AF_INET6) {
        let t = buf.as_ptr().cast::<MIB_TCP6TABLE_OWNER_PID>();
        for r in unsafe { table_rows(&buf, &raw const (*t).table, (*t).dwNumEntries) } {
            rows.push((r.dwState, IpAddr::V6(Ipv6Addr::from(r.ucRemoteAddr)), r.dwOwningPid));
        }
    }
    count_connections(rows)
}

fn count_connections(rows: impl IntoIterator<Item = (u32, IpAddr, u32)>) -> HashMap<u32, u32> {
    let mut out = HashMap::new();
    for (state, remote, pid) in rows {
        let local = match remote {
            IpAddr::V4(ip) => ip.is_loopback(),
            IpAddr::V6(ip) => ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
        };
        if state == MIB_TCP_STATE_ESTAB as u32 && pid != 0 && !local {
            *out.entry(pid).or_default() += 1;
        }
    }
    out
}

/// The TCP table with owning process ids for one address family, in u64 words for alignment.
fn tcp_table(family: u16) -> Option<Vec<u64>> {
    let mut size = 0u32;
    let mut buf: Vec<u64> = Vec::new();
    // Connections open and close between the two calls: retry if the table grew.
    for _ in 0..3 {
        let rc = unsafe { GetExtendedTcpTable(buf.as_mut_ptr().cast(), &mut size, 0, family as u32, TCP_TABLE_OWNER_PID_ALL, 0) };
        if rc == 0 && !buf.is_empty() {
            return Some(buf);
        }
        if rc != 0 && rc != 122 {
            // anything but ERROR_INSUFFICIENT_BUFFER
            return None;
        }
        buf = vec![0; (size as usize).div_ceil(8) + 1];
    }
    None
}

/// The rows of a table that starts with a count, never past the end of its buffer.
unsafe fn table_rows<T>(buf: &[u64], first: *const [T; 1], count: u32) -> &[T] {
    let start = first as usize - buf.as_ptr() as usize;
    let room = (buf.len() * 8).saturating_sub(start) / size_of::<T>();
    unsafe { std::slice::from_raw_parts(first.cast::<T>(), (count as usize).min(room)) }
}

fn mac(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join("-")
}

fn wide(units: &[u16]) -> String {
    String::from_utf16_lossy(&units[..units.iter().position(|&c| c == 0).unwrap_or(units.len())])
}

unsafe fn pwstr(p: *const u16) -> String {
    if p.is_null() {
        return String::new();
    }
    let len = (0..).take_while(|&i| unsafe { *p.add(i) } != 0).count();
    String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(p, len) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_addresses() {
        assert_eq!(mac(&[0x00, 0x1A, 0x2B, 0x3C, 0x4D, 0x5E]), "00-1A-2B-3C-4D-5E");
        assert_eq!(wide(&[b'W' as u16, b'i' as u16, 0, b'x' as u16]), "Wi");
        // sockaddr_in: family 2, port, then 192.168.1.20.
        let v4 = [2u8, 0, 0, 0, 192, 168, 1, 20, 0, 0, 0, 0, 0, 0, 0, 0];
        assert_eq!(sockaddr(v4.as_ptr()).as_deref(), Some("192.168.1.20"));
        // sockaddr_in6 with fe80::1 is skipped.
        let mut v6 = [0u8; 28];
        v6[0] = 23;
        v6[8] = 0xfe;
        v6[9] = 0x80;
        v6[23] = 1;
        assert_eq!(sockaddr(v6.as_ptr()), None);
    }

    #[test]
    fn counts_open_connections_to_other_machines() {
        let est = MIB_TCP_STATE_ESTAB as u32;
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let rows = [
            (est, ip("142.250.1.1"), 10),
            (est, ip("2a00:1450::1"), 10),
            (est, ip("127.0.0.1"), 10),        // loopback
            (est, ip("::ffff:127.0.0.1"), 10), // loopback, IPv4-mapped
            (2, ip("0.0.0.0"), 11),            // listening
            (est, ip("192.168.4.1"), 0),       // no owner
            (est, ip("192.168.4.20"), 12),
        ];
        let c = count_connections(rows);
        assert_eq!((c.get(&10), c.get(&11), c.get(&12), c.len()), (Some(&2), None, Some(&1), 2));
    }
}
