//! Native bridge for the «Аукцион» tab.
//!
//! The page runs on the virtual `https://stalzone.app` origin and cannot call
//! the data sources directly (no CORS headers). This module receives small
//! percent-encoded commands from the WebView over wry's IPC channel, performs
//! HTTPS requests through WinHTTP on a worker thread, keeps optional EXBO API
//! credentials in `%LOCALAPPDATA%\StalzoneCalc\auction-auth.json` and posts
//! results back to the page as `window.__nativeReply({...})`.
//!
//! Two auction sources are supported:
//! - `public` (default): the open web API of lunar-zone.ru, region RU, no keys;
//! - `official`: `eapi.stalzone.com` with the user's own EXBO API keys.
//! Credentials are only ever attached to official API requests.

use std::ffi::c_void;
use std::path::PathBuf;
use std::ptr;

use tao::event_loop::EventLoopProxy;
use windows::core::{w, Error, PCWSTR};
use windows::Win32::Networking::WinHttp::{
    WinHttpAddRequestHeaders, WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
    WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
    WinHttpSendRequest, WinHttpSetOption, WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_ADDREQ_FLAG_ADD, WINHTTP_ADDREQ_FLAG_REPLACE,
    WINHTTP_DECOMPRESSION_FLAG_DEFLATE, WINHTTP_DECOMPRESSION_FLAG_GZIP, WINHTTP_FLAG_SECURE,
    WINHTTP_OPTION_DECOMPRESSION, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_RAW_HEADERS_CRLF,
    WINHTTP_QUERY_STATUS_CODE,
};

pub enum UserEvent {
    Eval(String),
}

const PROD_HOST: &str = "eapi.stalzone.com";
const DEMO_HOST: &str = "dapi.stalzone.com";
const PUBLIC_HOST: &str = "lunar-zone.ru";
const AGENT: &str = "StalzoneCalc/2.1";
const REGION: &str = "RU";
/// Hard cap for a single API response (bytes). Real responses are far smaller.
const MAX_BODY: usize = 8 * 1024 * 1024;
const TIMEOUT_RESOLVE_MS: i32 = 8_000;
const TIMEOUT_CONNECT_MS: i32 = 10_000;
const TIMEOUT_SEND_MS: i32 = 15_000;
/// Upstream auction requests (and their public mirror) sometimes take 10–30 s.
/// The old 25 s limit surfaced as WinHTTP `0x80072EE2` timeouts too often.
const TIMEOUT_RECEIVE_MS: i32 = 40_000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Provider {
    Official,
    Public,
}

impl Provider {
    fn source(self) -> &'static str {
        match self {
            Provider::Official => "official",
            Provider::Public => "public",
        }
    }
}

/// Production API by default. `STALZONE_EAPI_HOST=dapi.stalzone.com` switches
/// to the official demo API (fake data) for local testing; any other value is
/// ignored. No credentials are ever compiled into the executable.
pub fn api_host() -> &'static str {
    match std::env::var("STALZONE_EAPI_HOST") {
        Ok(value) if value.trim().eq_ignore_ascii_case(DEMO_HOST) => DEMO_HOST,
        _ => PROD_HOST,
    }
}

fn auth_path() -> PathBuf {
    crate::app_dir().join("auction-auth.json")
}

#[derive(Clone)]
struct Auth {
    client_id: String,
    client_secret: String,
}

/* ---------------- tiny JSON / encoding helpers ---------------- */

fn json_str(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn opt_json_str(value: Option<&str>) -> String {
    match value {
        Some(text) => json_str(text),
        None => "null".to_string(),
    }
}

fn json_escape(value: &str) -> String {
    let quoted = json_str(value);
    quoted[1..quoted.len() - 1].to_string()
}

fn pct_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16)?;
                let lo = (bytes[i + 2] as char).to_digit(16)?;
                out.push((hi * 16 + lo) as u8);
                i += 3;
            }
            b'%' => return None,
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn pct_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn sanitize_id(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(24)
        .collect()
}

/// Reads a string field from a flat JSON object (the auth file we write).
fn json_get_string(raw: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let mut idx = raw.find(&needle)? + needle.len();
    let bytes = raw.as_bytes();
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    if bytes.get(idx) != Some(&b':') {
        return None;
    }
    idx += 1;
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    if bytes.get(idx) != Some(&b'"') {
        return None;
    }
    idx += 1;
    let mut out = String::new();
    let mut chars = raw[idx..].chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => return Some(out),
            '\\' => match chars.next()? {
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                '/' => out.push('/'),
                'b' => out.push('\u{08}'),
                'f' => out.push('\u{0c}'),
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                'u' => {
                    let hex: String = chars.by_ref().take(4).collect();
                    if hex.len() != 4 {
                        return None;
                    }
                    let code = u32::from_str_radix(&hex, 16).ok()?;
                    out.push(char::from_u32(code)?);
                }
                _ => return None,
            },
            c => out.push(c),
        }
    }
    None
}

/* ---------------- credential storage ---------------- */

fn clean_credential(raw: &str, max_len: usize) -> Result<String, String> {
    let mut value = raw.trim();
    // Users often copy `Client-Id: 30` or a quoted value from the bot message.
    for prefix in ["Client-Id:", "Client-Secret:", "client-id:", "client-secret:"] {
        if let Some(rest) = value.strip_prefix(prefix) {
            value = rest.trim();
        }
    }
    let value = value.trim_matches('"').trim_matches('\'').trim();
    if value.is_empty() {
        return Err("поле не заполнено".to_string());
    }
    if value.len() > max_len {
        return Err("слишком длинное значение".to_string());
    }
    if !value.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return Err("недопустимые символы (нужны только ASCII-символы без пробелов)".to_string());
    }
    Ok(value.to_string())
}

fn read_auth() -> Option<Auth> {
    let raw = std::fs::read_to_string(auth_path()).ok()?;
    let client_id = json_get_string(&raw, "clientId")?;
    let client_secret = json_get_string(&raw, "clientSecret")?;
    let client_id = clean_credential(&client_id, 200).ok()?;
    let client_secret = clean_credential(&client_secret, 400).ok()?;
    Some(Auth {
        client_id,
        client_secret,
    })
}

fn save_auth(client_id: &str, client_secret: &str) -> Result<(), String> {
    let dir = crate::app_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("не удалось создать папку данных: {e}"))?;
    let content = format!(
        "{{\n  \"clientId\": \"{}\",\n  \"clientSecret\": \"{}\"\n}}\n",
        json_escape(client_id),
        json_escape(client_secret)
    );
    let path = auth_path();
    std::fs::write(&path, content).map_err(|e| format!("не удалось сохранить файл ключей: {e}"))
}

fn clear_auth() {
    let path = auth_path();
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
}

/* ---------------- IPC dispatch ---------------- */

pub fn handle_message(raw: String, proxy: EventLoopProxy<UserEvent>) {
    let parts: Option<Vec<String>> = raw.split('|').map(pct_decode).collect();
    std::thread::spawn(move || {
        let json = match parts {
            Some(parts) if !parts.is_empty() => {
                let request_id = parts.get(1).map(|v| sanitize_id(v)).unwrap_or_default();
                let args: &[String] = if parts.len() > 2 { &parts[2..] } else { &[] };
                dispatch(&request_id, &parts[0], args)
            }
            _ => format!(
                "{{\"id\":\"\",\"type\":\"error\",\"ok\":false,\"error\":{}}}",
                json_str("Некорректное сообщение моста")
            ),
        };
        let script = format!("window.__nativeReply && window.__nativeReply({json});");
        let _ = proxy.send_event(UserEvent::Eval(script));
    });
}

fn dispatch(id: &str, cmd: &str, args: &[String]) -> String {
    match cmd {
        "auth_status" => auth_reply(id, read_auth().as_ref(), api_host(), None),
        "auth_save" => {
            let client_id = clean_credential(args.first().map(String::as_str).unwrap_or(""), 200);
            let client_secret = clean_credential(args.get(1).map(String::as_str).unwrap_or(""), 400);
            match (client_id, client_secret) {
                (Ok(client_id), Ok(client_secret)) => match save_auth(&client_id, &client_secret) {
                    Ok(()) => {
                        crate::log("auction: credentials saved");
                        let auth = Auth {
                            client_id,
                            client_secret,
                        };
                        auth_reply(id, Some(&auth), api_host(), None)
                    }
                    Err(message) => auth_reply(id, None, api_host(), Some(&message)),
                },
                (Err(message), _) => auth_reply(
                    id,
                    None,
                    api_host(),
                    Some(&format!("Client-Id: {message}")),
                ),
                (_, Err(message)) => auth_reply(
                    id,
                    None,
                    api_host(),
                    Some(&format!("Client-Secret: {message}")),
                ),
            }
        }
        "auth_clear" => {
            clear_auth();
            crate::log("auction: credentials cleared");
            auth_reply(id, None, api_host(), None)
        }
        "lots" | "history" => {
            let provider = match args.get(3).map(|value| value.as_str()) {
                Some(value) if value.eq_ignore_ascii_case("official") => Provider::Official,
                _ => Provider::Public,
            };
            let host = match provider {
                Provider::Official => api_host(),
                Provider::Public => PUBLIC_HOST,
            };
            let item = args.first().map(String::as_str).unwrap_or("");
            if !valid_item_id(item) {
                return api_reply_raw(
                    id,
                    host,
                    provider,
                    ApiResponse::error("Некорректный идентификатор предмета"),
                );
            }
            let limit = args
                .get(1)
                .and_then(|value| value.parse::<u32>().ok())
                .unwrap_or(200)
                .clamp(1, 200);
            let offset = args
                .get(2)
                .and_then(|value| value.parse::<u32>().ok())
                .unwrap_or(0)
                .min(1_000_000);

            let response = match provider {
                Provider::Official => {
                    let Some(auth) = read_auth() else {
                        return api_reply_raw(
                            id,
                            host,
                            provider,
                            ApiResponse::error_status(401, "Ключи API не сохранены"),
                        );
                    };
                    let path = format!(
                        "/{REGION}/auction/{item}/{cmd}?limit={limit}&offset={offset}&additional=true"
                    );
                    unsafe { http_get(host, &path, Some(&auth), provider) }
                }
                Provider::Public => {
                    let path = if cmd == "lots" {
                        format!(
                            "/web-api/auction/live/lots?item={item}&region=ru&sort=buyout_price&order=asc&limit={limit}&offset={offset}"
                        )
                    } else {
                        format!(
                            "/web-api/auction/live/history?item={item}&region=ru&limit={limit}&offset={offset}"
                        )
                    };
                    // No credentials and no cache-busting headers: lunar-zone.ru
                    // serves fresh data from its own cache far faster than the
                    // upstream auction API answers.
                    unsafe { http_get(host, &path, None, provider) }
                }
            };
            if let Some(error) = &response.error {
                let tag = if provider == Provider::Public {
                    " (public)"
                } else {
                    ""
                };
                crate::log(&format!("auction: {cmd} {item}{tag} failed: {error}"));
            }
            api_reply_raw(id, host, provider, response)
        }
        _ => format!(
            "{{\"id\":{},\"type\":\"error\",\"ok\":false,\"error\":{}}}",
            json_str(id),
            json_str(&format!("Неизвестная команда: {cmd}"))
        ),
    }
}

fn valid_item_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 32
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn auth_reply(id: &str, auth: Option<&Auth>, host: &str, error: Option<&str>) -> String {
    match (auth, error) {
        (Some(auth), None) => format!(
            "{{\"id\":{},\"type\":\"auth\",\"ok\":true,\"configured\":true,\"clientId\":{},\"host\":{},\"demo\":{}}}",
            json_str(id),
            json_str(&auth.client_id),
            json_str(host),
            host != PROD_HOST
        ),
        _ => format!(
            "{{\"id\":{},\"type\":\"auth\",\"ok\":{},\"configured\":false,\"clientId\":\"\",\"host\":{},\"demo\":{},\"error\":{}}}",
            json_str(id),
            error.is_none(),
            json_str(host),
            host != PROD_HOST,
            opt_json_str(error)
        ),
    }
}

fn api_reply_raw(id: &str, host: &str, provider: Provider, response: ApiResponse) -> String {
    let ok = response.error.is_none() && (200..300).contains(&response.status);
    format!(
        "{{\"id\":{},\"type\":\"api\",\"ok\":{},\"status\":{},\"source\":{},\"body\":{},\"error\":{},\"rlLimit\":{},\"rlRemaining\":{},\"rlReset\":{},\"age\":{},\"cf\":{},\"host\":{}}}",
        json_str(id),
        ok,
        response.status,
        json_str(provider.source()),
        json_str(&response.body),
        opt_json_str(response.error.as_deref()),
        response.rl_limit,
        response.rl_remaining,
        response.rl_reset,
        response.age,
        json_str(&response.cf),
        json_str(host)
    )
}

/* ---------------- WinHTTP ---------------- */

#[derive(Default)]
struct ApiResponse {
    status: u16,
    body: String,
    error: Option<String>,
    rl_limit: i64,
    rl_remaining: i64,
    rl_reset: i64,
    age: i64,
    cf: String,
}

impl ApiResponse {
    fn error(message: &str) -> Self {
        Self {
            error: Some(message.to_string()),
            rl_limit: -1,
            rl_remaining: -1,
            rl_reset: -1,
            age: -1,
            ..Default::default()
        }
    }

    fn error_status(status: u16, message: &str) -> Self {
        Self {
            status,
            error: Some(message.to_string()),
            rl_limit: -1,
            rl_remaining: -1,
            rl_reset: -1,
            age: -1,
            ..Default::default()
        }
    }
}

struct Handle(*mut c_void);

impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = WinHttpCloseHandle(self.0);
            }
        }
    }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn http_get(host: &str, path: &str, auth: Option<&Auth>, provider: Provider) -> ApiResponse {
    unsafe {
        let agent = wide(AGENT);
        let mut raw_session = WinHttpOpen(
            PCWSTR(agent.as_ptr()),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if raw_session.is_null() {
            raw_session = WinHttpOpen(
                PCWSTR(agent.as_ptr()),
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            );
        }
        if raw_session.is_null() {
            return ApiResponse::error(&format!(
                "WinHTTP не инициализирован: {}",
                Error::from_thread()
            ));
        }
        let session = Handle(raw_session);
        let _ = WinHttpSetTimeouts(
            session.0,
            TIMEOUT_RESOLVE_MS,
            TIMEOUT_CONNECT_MS,
            TIMEOUT_SEND_MS,
            TIMEOUT_RECEIVE_MS,
        );

        let host_w = wide(host);
        let raw_connect = WinHttpConnect(session.0, PCWSTR(host_w.as_ptr()), 443, 0);
        if raw_connect.is_null() {
            return ApiResponse::error(&format!(
                "Не удалось подключиться к {host}: {}",
                Error::from_thread()
            ));
        }
        let connect = Handle(raw_connect);

        let path_w = wide(path);
        let accept = [w!("application/json"), PCWSTR::null()];
        let raw_request = WinHttpOpenRequest(
            connect.0,
            w!("GET"),
            PCWSTR(path_w.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            accept.as_ptr(),
            WINHTTP_FLAG_SECURE,
        );
        if raw_request.is_null() {
            return ApiResponse::error(&format!(
                "Не удалось создать запрос: {}",
                Error::from_thread()
            ));
        }
        let request = Handle(raw_request);

        // Ask WinHTTP to decode gzip/deflate transparently. If the option is
        // unavailable we simply don't advertise compression to the server.
        let decompress_flags: u32 =
            WINHTTP_DECOMPRESSION_FLAG_GZIP | WINHTTP_DECOMPRESSION_FLAG_DEFLATE;
        let flag_bytes = decompress_flags.to_ne_bytes();
        let decompress = WinHttpSetOption(
            Some(request.0 as *const c_void),
            WINHTTP_OPTION_DECOMPRESSION,
            Some(&flag_bytes),
        )
        .is_ok();

        let mut headers = String::new();
        headers.push_str("Accept: application/json\r\n");
        if decompress {
            headers.push_str("Accept-Encoding: gzip, deflate\r\n");
        }
        if provider == Provider::Official {
            headers.push_str("Cache-Control: no-cache\r\n");
            headers.push_str("Pragma: no-cache\r\n");
        }
        // Every request goes through a fresh session anyway; closing the connection
        // avoids WinHTTP stalling on pooled keep-alive sockets that Cloudflare closes.
        headers.push_str("Connection: close\r\n");
        if provider == Provider::Official {
            if let Some(auth) = auth {
                headers.push_str(&format!("Client-Id: {}\r\n", auth.client_id));
                headers.push_str(&format!("Client-Secret: {}\r\n", auth.client_secret));
            }
        }
        let headers_w = wide(&headers);
        if let Err(error) = WinHttpAddRequestHeaders(
            request.0,
            &headers_w[..headers_w.len() - 1],
            WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE,
        ) {
            return ApiResponse::error(&format!("Не удалось задать заголовки запроса: {error}"));
        }

        if let Err(error) = WinHttpSendRequest(request.0, None, None, 0, 0, 0) {
            return ApiResponse::error(&format!(
                "Не удалось отправить запрос к {host}: {error}"
            ));
        }
        if let Err(error) = WinHttpReceiveResponse(request.0, ptr::null_mut()) {
            return ApiResponse::error(&format!("Нет ответа от {host}: {error}"));
        }

        let mut response = ApiResponse {
            rl_limit: -1,
            rl_remaining: -1,
            rl_reset: -1,
            age: -1,
            ..Default::default()
        };

        let mut status: u32 = 0;
        let mut status_len = std::mem::size_of::<u32>() as u32;
        let _ = WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status as *mut u32 as *mut c_void),
            &mut status_len,
            ptr::null_mut(),
        );
        response.status = status as u16;

        let raw_headers = query_raw_headers(request.0);
        for line in raw_headers.split("\r\n").skip(1) {
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            let name = name.trim().to_ascii_lowercase();
            let value = value.trim();
            match name.as_str() {
                "x-ratelimit-limit" => response.rl_limit = value.parse().unwrap_or(-1),
                "x-ratelimit-remaining" => response.rl_remaining = value.parse().unwrap_or(-1),
                "x-ratelimit-reset" => response.rl_reset = value.parse().unwrap_or(-1),
                "age" => response.age = value.parse().unwrap_or(-1),
                "cf-cache-status" => response.cf = value.to_string(),
                _ => {}
            }
        }

        let mut body: Vec<u8> = Vec::new();
        loop {
            let mut available: u32 = 0;
            if let Err(error) = WinHttpQueryDataAvailable(request.0, &mut available) {
                response.error = Some(format!("Ошибка чтения ответа: {error}"));
                break;
            }
            if available == 0 {
                break;
            }
            if body.len() + available as usize > MAX_BODY {
                response.error = Some("Ответ API слишком большой".to_string());
                break;
            }
            let mut chunk = vec![0u8; available as usize];
            let mut read: u32 = 0;
            if let Err(error) =
                WinHttpReadData(request.0, chunk.as_mut_ptr() as *mut c_void, available, &mut read)
            {
                response.error = Some(format!("Ошибка чтения ответа: {error}"));
                break;
            }
            if read == 0 {
                break;
            }
            chunk.truncate(read as usize);
            body.extend_from_slice(&chunk);
        }

        if response.error.is_none() {
            if body.starts_with(&[0x1f, 0x8b]) {
                response.error = Some("API вернул сжатый ответ, который не удалось распаковать".to_string());
            } else {
                let text = String::from_utf8_lossy(&body);
                let text = text.trim_start_matches('\u{feff}').trim_end_matches('\0');
                response.body = text.to_string();
            }
        }
        response
    }
}

unsafe fn query_raw_headers(request: *mut c_void) -> String {
    unsafe {
        let mut byte_len: u32 = 0;
        let _ = WinHttpQueryHeaders(
            request,
            WINHTTP_QUERY_RAW_HEADERS_CRLF,
            PCWSTR::null(),
            None,
            &mut byte_len,
            ptr::null_mut(),
        );
        if byte_len == 0 {
            return String::new();
        }
        let mut buffer = vec![0u16; (byte_len as usize) / 2 + 4];
        let mut size = (buffer.len() * 2) as u32;
        if WinHttpQueryHeaders(
            request,
            WINHTTP_QUERY_RAW_HEADERS_CRLF,
            PCWSTR::null(),
            Some(buffer.as_mut_ptr() as *mut c_void),
            &mut size,
            ptr::null_mut(),
        )
        .is_err()
        {
            return String::new();
        }
        let count = ((size as usize) / 2).min(buffer.len());
        let slice = &buffer[..count];
        let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        String::from_utf16_lossy(&slice[..end])
    }
}

// Keep the encoder referenced from `mod.rs` tests/tools even though the page
// uses `encodeURIComponent`; it documents the wire format of the IPC channel.
#[allow(dead_code)]
fn encode_message(fields: &[&str]) -> String {
    fields
        .iter()
        .map(|field| pct_encode(field))
        .collect::<Vec<_>>()
        .join("|")
}
