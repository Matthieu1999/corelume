//! Asking GitHub for a newer release, and running its installer when the user asks.
//! Nothing here runs on its own: only the "Check for updates" button in Settings calls it.
//! Adapted from ShojiScreens, for a Corelume that may run elevated: the installer it starts runs
//! with administrator rights, so the file is checked while no other program can change it, and
//! it runs only if the release key built into Corelume signed it.

use serde_json::Value;
use std::io::{Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;
use windows_sys::Win32::Networking::WinHttp::{
    WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryHeaders, WinHttpReadData,
    WinHttpReceiveResponse, WinHttpSendRequest,
};
use windows_sys::Win32::Security::Cryptography::{
    BCRYPT_ECCPUBLIC_BLOB, BCRYPT_ECDSA_P256_ALG_HANDLE, BCRYPT_SHA256_ALG_HANDLE, BCryptDestroyKey, BCryptHash,
    BCryptImportKeyPair, BCryptVerifySignature,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

const LATEST: &str = "https://api.github.com/repos/Matthieu1999/corelume/releases/latest";
const FILE_SHARE_READ: u32 = 1;

#[derive(Debug, PartialEq)]
struct Release {
    version: String,
    installer: Option<Installer>,
}

#[derive(Clone, Debug, PartialEq)]
struct Installer {
    url: String,
    /// The address of its signature, the same file name plus `.sig`, when the release has one.
    signature: Option<String>,
}

/// The public release key: the X and Y of a point on the P-256 curve, in hexadecimal.
/// `scripts/sign-release.ps1` signs installers with its private half, which stays with the owner.
const RELEASE_KEY: &str = include_str!("../../release-key.pub");

/// Debug builds only: CORELUME_UPDATE_URL points the check at a local server, where plain
/// http is allowed. Never in a release: any program can set it, and Corelume may run elevated.
fn test_url() -> Option<String> {
    if cfg!(debug_assertions) { std::env::var("CORELUME_UPDATE_URL").ok() } else { None }
}

/// The key installers must be signed with. Debug builds only: CORELUME_UPDATE_KEY replaces it,
/// to test updates with a throwaway key.
fn release_key() -> Result<Vec<u8>, String> {
    let test = if cfg!(debug_assertions) { std::env::var("CORELUME_UPDATE_KEY").ok() } else { None };
    from_hex(test.as_deref().unwrap_or(RELEASE_KEY).trim())
        .filter(|key| key.len() == 64)
        .ok_or_else(|| "the release key built into Corelume is not valid".into())
}

fn from_hex(text: &str) -> Option<Vec<u8>> {
    if !text.is_ascii() || !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok()).collect()
}

/// Addresses from GitHub's answer are downloaded only over https.
fn allowed(url: &str) -> Result<(), String> {
    if url.starts_with("https://") || (test_url().is_some() && url.starts_with("http://")) {
        Ok(())
    } else {
        Err(format!("refused address: {url}"))
    }
}

/// The newer version GitHub has, or None when this one is the latest.
pub fn latest() -> Result<Option<String>, String> {
    Ok(newer_release()?.map(|r| r.version))
}

/// Downloads the latest installer and its signature, and starts the installer if the release
/// key signed it.
pub fn install_latest() -> Result<(), String> {
    let release = newer_release()?.ok_or("Corelume is already up to date")?;
    let installer = release.installer.ok_or("this version has no installer yet")?;
    let signature = installer.signature.ok_or("this version's installer is not signed: download it from GitHub by hand")?;
    allowed(&installer.url)?;
    allowed(&signature)?;
    let fetch = |url: &str| match get(url)? {
        (200, bytes) => Ok(bytes),
        (status, _) => Err(format!("the download answered with status {status}")),
    };
    let bytes = fetch(&installer.url)?;
    run_checked(&bytes, &fetch(&signature)?)
}

fn newer_release() -> Result<Option<Release>, String> {
    let (status, body) = get(&test_url().unwrap_or_else(|| LATEST.into()))?;
    match status {
        // No release published yet.
        404 => Ok(None),
        200 => {
            let json: Value = serde_json::from_slice(&body).map_err(|e| format!("unexpected answer from GitHub: {e}"))?;
            let release = parse(&json)?;
            Ok(newer(&release.version, env!("CARGO_PKG_VERSION")).then_some(release))
        }
        _ => Err(format!("GitHub answered with status {status}")),
    }
}

/// Saves the installer, checks the saved file's signature while the file is locked against
/// writes, deletes and renames, and starts it from that locked file. Elevated, it goes next to
/// corelume.exe (Program Files, which only administrators can write to), never to TEMP, which any
/// program can redirect.
fn run_checked(bytes: &[u8], signature: &[u8]) -> Result<(), String> {
    let key = release_key()?;
    let dir = if super::tasks::is_elevated() {
        std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)).ok_or("no folder for the installer")?
    } else {
        std::env::temp_dir()
    };
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let path = dir.join(format!("corelume-update-{}-{stamp}.exe", std::process::id()));
    let fail = |e: std::io::Error| format!("cannot save the installer: {e}");
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).share_mode(FILE_SHARE_READ).open(&path).map_err(fail)?;
    file.write_all(bytes).map_err(fail)?;
    drop(file);
    // Windows cannot start a file someone holds open for writing: reopen it read-only.
    let mut lock = std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(&path).map_err(fail)?;
    let mut saved = Vec::with_capacity(bytes.len());
    lock.read_to_end(&mut saved).map_err(fail)?;
    let checked = signed_by(&key, &saved, signature)
        .and_then(|valid| if valid { Ok(()) } else { Err("the downloaded installer is not signed with the Corelume release key".into()) });
    if let Err(e) = checked {
        drop(lock);
        let _ = std::fs::remove_file(&path);
        return Err(e);
    }
    let started = if open(&path) { Ok(()) } else { Err("cannot start the installer".into()) };
    drop(lock);
    started
}

/// Opens a file or a URL with its default program: the installer with its usual wizard (elevated
/// already, or through the UAC prompt), a URL in the default browser. False if it did not start.
pub fn open(target: impl AsRef<std::ffi::OsStr>) -> bool {
    let (verb, file) = (wide("open"), wide(target));
    let result = unsafe {
        ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL)
    };
    // ShellExecute reports success with a value above 32.
    result as isize > 32
}

fn parse(json: &Value) -> Result<Release, String> {
    let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).map(str::to_string);
    let tag = text(json, "tag_name").ok_or("the release has no tag")?;
    let assets: Vec<(String, String)> = json.get("assets").and_then(Value::as_array).into_iter().flatten()
        .filter_map(|a| Some((text(a, "name")?, text(a, "browser_download_url")?)))
        .filter(|(_, url)| !url.is_empty())
        .collect();
    let url_of = |name: &str| assets.iter().find(|(n, _)| n == name).map(|(_, url)| url.clone());
    // The setup cargo tauri build makes, Corelume_1.2.3_x64-setup.exe, and its signature, the same name plus .sig.
    let installer = assets.iter().find(|(name, _)| name.starts_with("Corelume_") && name.ends_with("_x64-setup.exe"))
        .map(|(name, url)| Installer { url: url.clone(), signature: url_of(&format!("{name}.sig")) });
    Ok(Release { version: tag.trim_start_matches('v').to_string(), installer })
}

/// Whether `a` is a later version than `b`, comparing major, minor and patch as numbers.
fn newer(a: &str, b: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> { v.split(['.', '-', '+']).take(3).map(|p| p.parse().unwrap_or(0)).collect() };
    parts(a) > parts(b)
}

/// `https://host[:port]/path` into its parts, for WinHTTP.
fn split_url(url: &str) -> Result<(bool, String, u16, String), String> {
    let bad = || format!("not a web address: {url}");
    let (scheme, rest) = url.split_once("://").ok_or_else(bad)?;
    let secure = match scheme {
        "https" => true,
        "http" => false,
        _ => return Err(bad()),
    };
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, p.parse().map_err(|_| bad())?),
        None => (authority, if secure { 443 } else { 80 }),
    };
    if host.is_empty() {
        return Err(bad());
    }
    let path = if path.is_empty() { "/" } else { path };
    Ok((secure, host.to_string(), port, path.to_string()))
}

fn wide(s: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    s.as_ref().encode_wide().chain([0]).collect()
}

/// A GET request through WinHTTP, which uses the system proxy and follows redirects (never
/// from https to http), as GitHub's downloads need. Returns the status code and the body.
fn get(url: &str) -> Result<(u32, Vec<u8>), String> {
    let (secure, host, port, path) = split_url(url)?;
    let fail = |step: &str| format!("network error ({step}): {}", std::io::Error::last_os_error());
    let agent = wide(format!("Corelume/{}", env!("CARGO_PKG_VERSION")));
    let (host, path, verb) = (wide(&host), wide(&path), wide("GET"));
    let headers = wide("Accept: application/vnd.github+json\r\n");
    let null = std::ptr::null();
    unsafe {
        let session = Handle(WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, null, null, 0));
        let connect = Handle(WinHttpConnect(session.0, host.as_ptr(), port, 0));
        let flags = if secure { WINHTTP_FLAG_SECURE } else { 0 };
        let request = Handle(WinHttpOpenRequest(connect.0, verb.as_ptr(), path.as_ptr(), null, null, std::ptr::null(), flags));
        if session.0.is_null() || connect.0.is_null() || request.0.is_null() {
            return Err(fail("open"));
        }
        // -1 (u32::MAX): the headers end with their NUL.
        if WinHttpSendRequest(request.0, headers.as_ptr(), u32::MAX, std::ptr::null(), 0, 0, 0) == 0 {
            return Err(fail("send"));
        }
        if WinHttpReceiveResponse(request.0, std::ptr::null_mut()) == 0 {
            return Err(fail("receive"));
        }
        let (mut status, mut size) = (0u32, size_of::<u32>() as u32);
        let level = WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER;
        if WinHttpQueryHeaders(request.0, level, null, (&raw mut status).cast(), &mut size, std::ptr::null_mut()) == 0 {
            return Err(fail("status"));
        }
        let (mut body, mut chunk) = (Vec::new(), vec![0u8; 64 * 1024]);
        loop {
            let mut read = 0u32;
            if WinHttpReadData(request.0, chunk.as_mut_ptr().cast(), chunk.len() as u32, &mut read) == 0 {
                return Err(fail("read"));
            }
            if read == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..read as usize]);
        }
        Ok((status, body))
    }
}

/// Closes a WinHTTP handle when it goes out of scope.
struct Handle(*mut core::ffi::c_void);

impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { WinHttpCloseHandle(self.0) };
        }
    }
}

/// Whether `signature` is the ECDSA P-256 signature of the SHA-256 of `data` by `public_key`
/// (X then Y, 64 bytes). The signature is R then S, 64 bytes, as .NET and Windows write it.
fn signed_by(public_key: &[u8], data: &[u8], signature: &[u8]) -> Result<bool, String> {
    if public_key.len() != 64 || signature.len() != 64 {
        return Ok(false);
    }
    // A BCRYPT_ECCKEY_BLOB: the P-256 public key magic and the size of a coordinate, then X and Y.
    let mut blob = Vec::with_capacity(72);
    blob.extend_from_slice(&0x3153_4345u32.to_le_bytes());
    blob.extend_from_slice(&32u32.to_le_bytes());
    blob.extend_from_slice(public_key);
    let digest = sha256(data)?;
    unsafe {
        let mut key = std::ptr::null_mut();
        let null = std::ptr::null_mut();
        if BCryptImportKeyPair(BCRYPT_ECDSA_P256_ALG_HANDLE, null, BCRYPT_ECCPUBLIC_BLOB, &mut key, blob.as_ptr(), 72, 0) < 0 {
            return Err("the release key built into Corelume is not valid".into());
        }
        let valid = BCryptVerifySignature(key, std::ptr::null(), digest.as_ptr(), 32, signature.as_ptr(), 64, 0) == 0;
        BCryptDestroyKey(key);
        Ok(valid)
    }
}

fn sha256(bytes: &[u8]) -> Result<[u8; 32], String> {
    let mut digest = [0u8; 32];
    let status = unsafe {
        BCryptHash(BCRYPT_SHA256_ALG_HANDLE, std::ptr::null(), 0, bytes.as_ptr(), bytes.len() as u32, digest.as_mut_ptr(), 32)
    };
    if status < 0 {
        return Err("cannot compute the installer's checksum".into());
    }
    Ok(digest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use windows_sys::Win32::Security::Cryptography::BCRYPT_KEY_HANDLE;

    #[test]
    fn versions_compare_as_numbers() {
        assert!(newer("1.0.10", "1.0.9"));
        assert!(newer("2.0.0", "1.9.9"));
        assert!(!newer("1.0.3", "1.0.3"));
        assert!(!newer("1.0.2", "1.0.3"));
    }

    #[test]
    fn a_release_gives_its_installer_and_signature() {
        let mut release = json!({ "tag_name": "v1.2.0", "assets": [
            { "name": "PawnIO-2.2.0-source.zip", "browser_download_url": "https://example.com/src.zip" },
            { "name": "Corelume_1.2.0_x64-setup.exe", "browser_download_url": "https://example.com/setup.exe" },
            { "name": "Corelume_1.2.0_x64-setup.exe.sig", "browser_download_url": "https://example.com/setup.exe.sig" }
        ] });
        let r = parse(&release).unwrap();
        assert_eq!(r.version, "1.2.0");
        let signature = Some("https://example.com/setup.exe.sig".to_string());
        assert_eq!(r.installer, Some(Installer { url: "https://example.com/setup.exe".into(), signature }));

        release["assets"].as_array_mut().unwrap().pop();
        assert_eq!(parse(&release).unwrap().installer.unwrap().signature, None, "no signature, no installing from Corelume");
    }

    /// A key pair made by Windows, as the release key's private half would be.
    fn key_pair() -> (BCRYPT_KEY_HANDLE, Vec<u8>) {
        use windows_sys::Win32::Security::Cryptography::{BCryptExportKey, BCryptFinalizeKeyPair, BCryptGenerateKeyPair};
        unsafe {
            let mut key = std::ptr::null_mut();
            assert_eq!(BCryptGenerateKeyPair(BCRYPT_ECDSA_P256_ALG_HANDLE, &mut key, 256, 0), 0);
            assert_eq!(BCryptFinalizeKeyPair(key, 0), 0);
            let (mut blob, mut len) = ([0u8; 72], 0u32);
            assert_eq!(BCryptExportKey(key, std::ptr::null_mut(), BCRYPT_ECCPUBLIC_BLOB, blob.as_mut_ptr(), 72, &mut len, 0), 0);
            assert_eq!(len, 72);
            (key, blob[8..].to_vec())
        }
    }

    fn sign(key: BCRYPT_KEY_HANDLE, data: &[u8]) -> Vec<u8> {
        use windows_sys::Win32::Security::Cryptography::BCryptSignHash;
        let (mut signature, mut len, digest) = ([0u8; 64], 0u32, sha256(data).unwrap());
        let status = unsafe { BCryptSignHash(key, std::ptr::null(), digest.as_ptr(), 32, signature.as_mut_ptr(), 64, &mut len, 0) };
        assert_eq!(status, 0);
        signature[..len as usize].to_vec()
    }

    #[test]
    fn installers_must_be_signed_with_the_release_key() {
        let (key, public) = key_pair();
        let (other, other_public) = key_pair();
        let installer = b"Corelume_9.9.9_x64-setup.exe";
        let signature = sign(key, installer);
        assert_eq!(signed_by(&public, installer, &signature), Ok(true));
        assert_eq!(signed_by(&public, b"something else", &signature), Ok(false));
        assert_eq!(signed_by(&other_public, installer, &signature), Ok(false));
        assert_eq!(signed_by(&public, installer, &sign(other, installer)), Ok(false));
        assert_eq!(signed_by(&public, installer, &signature[..63]), Ok(false));
        unsafe {
            BCryptDestroyKey(key);
            BCryptDestroyKey(other);
        }
    }

    #[test]
    fn the_built_in_release_key_is_a_curve_point() {
        let key = from_hex(RELEASE_KEY.trim()).unwrap();
        assert_eq!(key.len(), 64);
        // Windows refuses a point that is not on the curve.
        assert!(signed_by(&key, b"", &[1; 64]).is_ok());
        assert_eq!(from_hex("0g"), None);
        assert_eq!(from_hex("abc"), None);
    }

    #[test]
    fn a_release_without_installer_or_tag() {
        assert_eq!(parse(&json!({ "tag_name": "v2.0.0", "assets": [] })).unwrap().installer, None);
        assert!(parse(&json!({ "assets": [] })).is_err());
    }

    #[test]
    fn only_https_addresses_outside_tests() {
        if test_url().is_none() {
            assert!(allowed("https://github.com/x").is_ok());
            assert!(allowed("http://github.com/x").is_err());
            assert!(allowed("file:///C:/x.exe").is_err());
        }
    }

    #[test]
    fn urls_split_for_winhttp() {
        assert_eq!(split_url(LATEST).unwrap(), (true, "api.github.com".into(), 443, "/repos/Matthieu1999/corelume/releases/latest".into()));
        assert_eq!(split_url("http://127.0.0.1:8765/latest.json").unwrap(), (false, "127.0.0.1".into(), 8765, "/latest.json".into()));
        assert!(split_url("ftp://example.com/").is_err());
        assert!(split_url("https://").is_err());
    }

    #[test]
    fn sha256_of_a_known_input() {
        let expected = from_hex("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad").unwrap();
        assert_eq!(sha256(b"abc").unwrap().to_vec(), expected);
    }

    #[test]
    #[ignore = "downloads the latest release from GitHub: cargo test -- --ignored"]
    fn the_latest_release_on_github_is_signed_with_the_release_key() {
        let (status, body) = get(LATEST).unwrap();
        assert_eq!(status, 200);
        let release = parse(&serde_json::from_slice(&body).unwrap()).unwrap();
        let installer = release.installer.expect("an installer");
        let (status, bytes) = get(&installer.url).unwrap();
        assert_eq!(status, 200);
        let (status, signature) = get(&installer.signature.expect("a signature")).unwrap();
        assert_eq!(status, 200);
        // The built-in key, never the debug override.
        assert_eq!(signed_by(&from_hex(RELEASE_KEY.trim()).unwrap(), &bytes, &signature), Ok(true));
        println!("v{}: {} bytes, signed with the release key", release.version, bytes.len());
    }
}
