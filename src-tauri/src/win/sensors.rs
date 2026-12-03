//! The readings only administrators get: CPU temperatures, power and clocks (PawnIO), and the
//! bytes each program reads from and writes to the drives. Corelume itself runs as the user, so
//! that other programs (window managers, Stream Deck, Windows' own snapping) can move and size
//! its window: Windows stops a program from moving the window of a more privileged one. A small
//! helper, `corelume.exe --sensors`, runs elevated through the `Corelume sensors` task, reads
//! these and answers Corelume over a named pipe that only the same user, on this PC, can open.
//! It never takes orders: each request byte only picks what the answer holds.

use super::cpu_temp::{self, Rated, Readings};
use super::topology::Core;
use super::{disk, tasks};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::windows::io::FromRawHandle;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use windows_sys::Win32::Foundation::{CloseHandle, ERROR_PIPE_CONNECTED, GetLastError, HANDLE, INVALID_HANDLE_VALUE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser};
use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX};
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// The helper's argument, given by its task.
pub const SENSORS_ARG: &str = "--sensors";
/// An answer is a few kB; anything longer is not from the helper.
const MAX_LINE: u64 = 4 << 20;

/// Sent once, as the helper's first line.
#[derive(Serialize, Deserialize)]
struct Hello {
    rated: Option<Rated>,
    /// Why the CPU sensors are unavailable.
    error: Option<String>,
}

/// One answer per request byte: `d` adds the drive bytes, anything else leaves them out.
#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Answer {
    pub readings: Readings,
    /// Each process's drive bytes since it started.
    pub disk: Option<HashMap<u32, (u64, u64)>>,
}

/// Where Corelume gets the readings that need admin.
pub enum Admin {
    /// Corelume itself runs elevated (started as administrator by hand): it reads them itself.
    Local(Option<Arc<Mutex<Readings>>>),
    Helper(Helper),
    None,
}

impl Admin {
    /// Starts the helper, or reads locally when already elevated. Also returns the CPU's rated
    /// values and, when the CPU sensors are missing, why.
    pub fn open(cores: &[Core]) -> (Self, Option<Rated>, Option<String>) {
        if tasks::is_elevated() {
            return match cpu_temp::start(cores) {
                Ok((r, rated)) => (Admin::Local(Some(r)), Some(rated), None),
                Err(e) => (Admin::Local(None), None, Some(e)),
            };
        }
        match Helper::start() {
            Ok((helper, hello)) => (Admin::Helper(helper), hello.rated, hello.error),
            Err(e) => (Admin::None, None, Some(e)),
        }
    }

    /// Whether the readings that need admin can come at all.
    pub fn available(&self) -> bool {
        !matches!(self, Admin::None)
    }

    /// The latest CPU readings and, when `disk`, the drive bytes.
    pub fn read(&mut self, disk: bool) -> Answer {
        match self {
            Admin::Local(r) => Answer {
                readings: r.as_ref().and_then(|t| t.lock().ok().map(|t| t.clone())).unwrap_or_default(),
                disk: disk.then(disk::process_disk_bytes).flatten(),
            },
            Admin::Helper(h) => match h.ask(disk) {
                Some(a) => a,
                // shortcut: a helper that stopped is not restarted; reopening Corelume restarts it.
                None => {
                    *self = Admin::None;
                    Default::default()
                }
            },
            Admin::None => Default::default(),
        }
    }
}

/// Corelume's end of the pipe.
pub struct Helper {
    pipe: BufReader<File>,
}

impl Helper {
    /// Runs the task, then waits for the helper's pipe and its first line.
    fn start() -> Result<(Self, Hello), String> {
        let missing = || "CPU temperatures and power need Corelume's sensor helper, which installing Corelume sets up".to_string();
        let name = pipe_name().ok_or_else(missing)?;
        // Without the task (a build that is not installed), only a helper started by hand answers.
        let tries = if tasks::run(tasks::SENSORS_TASK) { 100 } else { 1 };
        for _ in 0..tries {
            if let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(&name) {
                let mut helper = Self { pipe: BufReader::new(file) };
                let hello = helper.line::<Hello>().ok_or_else(missing)?;
                return Ok((helper, hello));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Err(missing())
    }

    fn ask(&mut self, disk: bool) -> Option<Answer> {
        self.pipe.get_mut().write_all(if disk { b"d" } else { b"r" }).ok()?;
        self.line()
    }

    /// One JSON line, at most MAX_LINE long.
    fn line<T: for<'de> Deserialize<'de>>(&mut self) -> Option<T> {
        let mut line = String::new();
        (&mut self.pipe).take(MAX_LINE).read_line(&mut line).ok().filter(|&n| n > 0)?;
        serde_json::from_str(&line).ok()
    }
}

/// Set once Corelume has connected, so the watchdog lets the helper live.
static CONNECTED: AtomicBool = AtomicBool::new(false);

/// The helper: answers one Corelume until it closes the pipe (quit, crash or update), then exits.
pub fn serve() {
    let (readings, hello) = match cpu_temp::start(&super::topology::cores()) {
        Ok((r, rated)) => (Some(r), Hello { rated: Some(rated), error: None }),
        Err(e) => (None, Hello { rated: None, error: Some(e) }),
    };
    let Some(mut pipe) = listen() else { return };
    if !send(&mut pipe, &hello) {
        return;
    }
    let mut request = [0u8; 1];
    while pipe.read_exact(&mut request).is_ok() {
        let answer = Answer {
            readings: readings.as_ref().and_then(|t| t.lock().ok().map(|t| t.clone())).unwrap_or_default(),
            disk: (request[0] == b'd').then(disk::process_disk_bytes).flatten(),
        };
        if !send(&mut pipe, &answer) {
            return;
        }
    }
}

fn send<T: Serialize>(pipe: &mut File, value: &T) -> bool {
    let Ok(mut line) = serde_json::to_string(value) else { return false };
    line.push('\n');
    pipe.write_all(line.as_bytes()).is_ok()
}

/// Creates the pipe, readable and writable by this user only, from this PC only, and waits for
/// Corelume. Gives up after 30 s: the task can be run by hand, with no Corelume to serve.
fn listen() -> Option<File> {
    let name: Vec<u16> = pipe_name()?.encode_utf16().chain([0]).collect();
    // System and this user may connect; a medium-integrity (not elevated) Corelume may write.
    let sddl: Vec<u16> = format!("D:P(A;;GA;;;SY)(A;;GRGW;;;{})S:(ML;;NW;;;ME)", user_sid()?).encode_utf16().chain([0]).collect();
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut sd, std::ptr::null_mut()) } == 0 {
        return None;
    }
    let attributes = SECURITY_ATTRIBUTES { nLength: size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd, bInheritHandle: 0 };
    // First instance only: if another program already holds the name, the helper does not share it.
    let pipe = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            64 * 1024,
            64 * 1024,
            0,
            &attributes,
        )
    };
    unsafe { LocalFree(sd) };
    if pipe == INVALID_HANDLE_VALUE {
        return None;
    }
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(30));
        if !CONNECTED.load(Ordering::SeqCst) {
            std::process::exit(0);
        }
    });
    // A Corelume that connected between the two calls is connected too.
    if unsafe { ConnectNamedPipe(pipe, std::ptr::null_mut()) } == 0 && unsafe { GetLastError() } != ERROR_PIPE_CONNECTED {
        unsafe { CloseHandle(pipe) };
        return None;
    }
    CONNECTED.store(true, Ordering::SeqCst);
    // SAFETY: a valid handle that nothing else owns.
    Some(unsafe { File::from_raw_handle(pipe) })
}

/// One pipe per user: another user signed in on the same PC runs their own helper.
fn pipe_name() -> Option<String> {
    Some(format!(r"\\.\pipe\corelume-sensors-{}", user_sid()?))
}

/// The user's SID as text ("S-1-5-21-…"), the same elevated or not.
fn user_sid() -> Option<String> {
    let mut token: HANDLE = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let mut buf = vec![0u64; 64];
    let mut len = 0u32;
    let ok = unsafe { GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), (buf.len() * 8) as u32, &mut len) };
    unsafe { CloseHandle(token) };
    if ok == 0 {
        return None;
    }
    let user = unsafe { &*buf.as_ptr().cast::<TOKEN_USER>() };
    let mut text: *mut u16 = std::ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) } == 0 {
        return None;
    }
    let len = (0..).take_while(|&i| unsafe { *text.add(i) } != 0).count();
    let sid = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, len) });
    unsafe { LocalFree(text.cast()) };
    Some(sid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_from_outside_are_checked() {
        let a: Answer = serde_json::from_str(r#"{"readings":{"package":51.5,"limit":"heat"},"disk":{"4":[1,2]}}"#).unwrap();
        assert_eq!((a.readings.package, a.readings.limit), (Some(51.5), Some(cpu_temp::Limit::Heat)));
        assert_eq!(a.disk.unwrap()[&4], (1, 2));
        let a: Answer = serde_json::from_str(r#"{"readings":{}}"#).unwrap();
        assert!(a.readings.limit.is_none() && a.disk.is_none());
        assert!(serde_json::from_str::<Answer>(r#"{"readings":{"limit":"<img>"}}"#).is_err(), "only heat and power are reasons");
        // The page gets the same words as before.
        assert_eq!(serde_json::to_string(&cpu_temp::Limit::Power).unwrap(), r#""power""#);
    }

    #[test]
    fn the_pipe_is_per_user() {
        let name = pipe_name().unwrap();
        assert!(name.starts_with(r"\\.\pipe\corelume-sensors-S-1-5-"), "{name}");
    }
}
