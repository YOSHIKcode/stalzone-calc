#![windows_subsystem = "windows"]

mod auction;

use std::ffi::c_void;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::WindowExtWindows;
use tao::window::{Icon, WindowBuilder};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{NavigationStartingEventHandler, NewWindowRequestedEventHandler};
use windows::core::{w, HSTRING, Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, HWND, SYSTEMTIME};
use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::SystemInformation::GetLocalTime;
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, MessageBoxW, SetForegroundWindow, ShowWindow, MB_ICONERROR, MB_OK, SW_RESTORE,
};
use wry::{WebContext, WebViewBuilder, WebViewExtWindows};

const TITLE: &str = "Stalzone — калькулятор закупки";
const WEB_VERSION: &str = "rust-12";
const ICON_BYTES: &[u8] = include_bytes!("../app.ico");

struct Asset {
    path: &'static str,
    bytes: &'static [u8],
}

const ASSETS: &[Asset] = &[
    Asset { path: "index.html", bytes: include_bytes!("../web/index.html") },
    Asset { path: "styles.css", bytes: include_bytes!("../web/styles.css") },
    Asset { path: "app.js", bytes: include_bytes!("../web/app.js") },
    Asset { path: "auction-catalog.js", bytes: include_bytes!("../web/auction-catalog.js") },
    Asset { path: "auction.js", bytes: include_bytes!("../web/auction.js") },
    Asset { path: "img/sweettooth.png", bytes: include_bytes!("../web/img/sweettooth.png") },
    Asset { path: "img/saltweed.png", bytes: include_bytes!("../web/img/saltweed.png") },
    Asset { path: "img/spiritfruit.png", bytes: include_bytes!("../web/img/spiritfruit.png") },
    Asset { path: "img/cubemelon.png", bytes: include_bytes!("../web/img/cubemelon.png") },
    Asset { path: "img/lemongrass.png", bytes: include_bytes!("../web/img/lemongrass.png") },
    Asset { path: "img/dust.png", bytes: include_bytes!("../web/img/dust.png") },
    Asset { path: "img/gas.png", bytes: include_bytes!("../web/img/gas.png") },
    Asset { path: "img/sugar.png", bytes: include_bytes!("../web/img/sugar.png") },
    Asset { path: "img/telomerase.png", bytes: include_bytes!("../web/img/telomerase.png") },
];

pub(crate) fn app_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("StalzoneCalc")
}

fn main() {
    let app_dir = app_dir();
    let www_dir = app_dir.join("www");
    let webview_dir = app_dir.join("webview");

    if let Err(error) = std::fs::create_dir_all(&www_dir) {
        fatal(&format!("Не удалось создать папку данных:\n{error}"));
        return;
    }
    if let Err(error) = std::fs::create_dir_all(&webview_dir) {
        fatal(&format!("Не удалось создать профиль WebView2:\n{error}"));
        return;
    }

    if second_instance() {
        return;
    }

    if let Err(error) = extract_assets(&www_dir) {
        log(&format!("asset extraction failed: {error}"));
    }

    let event_loop = EventLoopBuilder::<auction::UserEvent>::with_user_event().build();
    let ipc_proxy = event_loop.create_proxy();
    let mut builder = WindowBuilder::new()
        .with_title(TITLE)
        .with_inner_size(LogicalSize::new(1280.0, 860.0))
        .with_min_inner_size(LogicalSize::new(900.0, 600.0));

    if let Some(icon) = load_icon() {
        builder = builder.with_window_icon(Some(icon));
    }

    if let Some(monitor) = event_loop.primary_monitor() {
        let size = monitor.size().to_logical::<f64>(monitor.scale_factor());
        let x = ((size.width - 1280.0) / 2.0).max(0.0);
        let y = ((size.height - 860.0) / 2.0).max(0.0);
        builder = builder.with_position(LogicalPosition::new(x, y));
    }

    let window = match builder.build(&event_loop) {
        Ok(window) => window,
        Err(error) => {
            fatal(&format!("Не удалось создать окно:\n{error}"));
            return;
        }
    };

    enable_dark_title_bar(&window);

    let mut context = WebContext::new(Some(webview_dir));
    let webview = match WebViewBuilder::new_with_web_context(&mut context)
        .with_url("about:blank")
        .with_background_color((8, 11, 14, 255))
        .with_devtools(false)
        .with_ipc_handler(move |request| {
            auction::handle_message(request.body().clone(), ipc_proxy.clone());
        })
        .build(&window)
    {
        Ok(webview) => webview,
        Err(error) => {
            fatal(&format!(
                "Не удалось запустить WebView2.\n\n{error}\n\nПроверь, что установлен Microsoft Edge WebView2 Runtime."
            ));
            return;
        }
    };

    if let Err(error) = configure_webview(&webview, &www_dir) {
        fatal(&format!("Не удалось настроить WebView2:\n{error}"));
        return;
    }

    log("app started");

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(auction::UserEvent::Eval(script)) => {
                let _ = webview.evaluate_script(&script);
            }
            _ => {}
        }
    });
}

fn configure_webview(webview: &wry::WebView, www_dir: &Path) -> windows::core::Result<()> {
    let controller = webview.controller();
    let core = unsafe { controller.CoreWebView2()? };

    unsafe {
        let settings = core.Settings()?;
        settings.SetAreDefaultContextMenusEnabled(false)?;
        settings.SetAreDevToolsEnabled(false)?;
        settings.SetIsStatusBarEnabled(false)?;
        settings.SetIsZoomControlEnabled(false)?;
        settings.SetAreHostObjectsAllowed(false)?;
        // The auction tab talks to the native layer through web messages
        // (`window.chrome.webview.postMessage` → wry IPC handler).
        settings.SetIsWebMessageEnabled(true)?;

        if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
            let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
        }
        if let Ok(settings4) = settings.cast::<ICoreWebView2Settings4>() {
            let _ = settings4.SetIsGeneralAutofillEnabled(false);
            let _ = settings4.SetIsPasswordAutosaveEnabled(false);
        }
        if let Ok(settings6) = settings.cast::<ICoreWebView2Settings6>() {
            let _ = settings6.SetIsSwipeNavigationEnabled(false);
        }

        let folder = HSTRING::from(www_dir.to_string_lossy().as_ref());
        let core3: ICoreWebView2_3 = core.cast()?;
        core3.SetVirtualHostNameToFolderMapping(
            w!("stalzone.app"),
            &folder,
            COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW,
        )?;

        let navigation = NavigationStartingEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let mut uri = PWSTR::null();
                args.Uri(&mut uri)?;
                let uri = take_pwstr(uri);
                if !uri
                    .to_ascii_lowercase()
                    .starts_with("https://stalzone.app/")
                {
                    args.SetCancel(true)?;
                }
            }
            Ok(())
        }));
        let mut navigation_token = 0i64;
        core.add_NavigationStarting(&navigation, &mut navigation_token)?;

        let popup = NewWindowRequestedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                args.SetHandled(true)?;
            }
            Ok(())
        }));
        let mut popup_token = 0i64;
        core.add_NewWindowRequested(&popup, &mut popup_token)?;

        core.Navigate(w!("https://stalzone.app/index.html"))?;
    }

    Ok(())
}

fn take_pwstr(pointer: PWSTR) -> String {
    unsafe {
        let value = pointer.to_string().unwrap_or_default();
        CoTaskMemFree(Some(pointer.0 as *const c_void));
        value
    }
}

fn enable_dark_title_bar(window: &tao::window::Window) {
    unsafe {
        let hwnd = HWND(window.hwnd() as *mut c_void);
        let enabled: i32 = 1;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &enabled as *const i32 as *const c_void,
            std::mem::size_of::<i32>() as u32,
        );
    }
}

fn load_icon() -> Option<Icon> {
    let directory = ico::IconDir::read(Cursor::new(ICON_BYTES)).ok()?;
    let entry = directory.entries().iter().max_by_key(|entry| entry.width())?;
    let image = entry.decode().ok()?;
    Icon::from_rgba(image.rgba_data().to_vec(), image.width(), image.height()).ok()
}

fn extract_assets(www_dir: &Path) -> std::io::Result<()> {
    let version_file = www_dir.join(".version");
    let mut up_to_date = std::fs::read_to_string(&version_file)
        .map(|value| value.trim() == WEB_VERSION)
        .unwrap_or(false);

    if up_to_date {
        for asset in ASSETS {
            if !www_dir.join(asset.path).is_file() {
                up_to_date = false;
                break;
            }
        }
    }

    if up_to_date {
        return Ok(());
    }

    for asset in ASSETS {
        let target = www_dir.join(asset.path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(target, asset.bytes)?;
    }
    std::fs::write(version_file, WEB_VERSION)?;
    log("resources extracted");
    Ok(())
}

fn second_instance() -> bool {
    unsafe {
        let handle = CreateMutexW(None, true, w!("Local\\StalzoneCalc.SingleInstance"));
        if handle.is_err() {
            return false;
        }
        if windows::Win32::Foundation::GetLastError() != ERROR_ALREADY_EXISTS {
            return false;
        }
        let title = HSTRING::from(TITLE);
        if let Ok(hwnd) = FindWindowW(PCWSTR::null(), &title) {
            if !hwnd.is_invalid() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
                let _ = SetForegroundWindow(hwnd);
            }
        }
        true
    }
}

fn fatal(message: &str) {
    log(&format!("fatal: {message}"));
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(message),
            &HSTRING::from(TITLE),
            MB_OK | MB_ICONERROR,
        );
    }
}

fn log(message: &str) {
    let path = app_dir().join("app.log");

    if std::fs::metadata(&path)
        .map(|meta| meta.len() > 1_000_000)
        .unwrap_or(false)
    {
        let _ = std::fs::remove_file(&path);
    }

    let stamp = local_timestamp();
    let line = format!("{stamp}  {message}\r\n");
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut file| std::io::Write::write_all(&mut file, line.as_bytes()));
}

fn local_timestamp() -> String {
    let time: SYSTEMTIME = unsafe { GetLocalTime() };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute, time.wSecond
    )
}

#[cfg(not(target_env = "msvc"))]
mod loader {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;
    use std::sync::OnceLock;

    use windows::core::{PCSTR, PCWSTR, PWSTR};
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

    const E_FAIL: i32 = 0x8000_4005u32 as i32;
    const LOADER_DLL: &[u8] = include_bytes!("../WebView2Loader.dll");

    fn loader_path() -> PathBuf {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        base.join("StalzoneCalc").join("WebView2Loader.dll")
    }

    fn loader_module() -> Option<HMODULE> {
        static MODULE: OnceLock<isize> = OnceLock::new();
        let handle = *MODULE.get_or_init(|| unsafe {
            let path = loader_path();
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }

            let needs_write = std::fs::read(&path)
                .map(|existing| existing.as_slice() != LOADER_DLL)
                .unwrap_or(true);
            if needs_write {
                let _ = std::fs::write(&path, LOADER_DLL);
            }

            let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            match LoadLibraryW(PCWSTR(wide.as_ptr())) {
                Ok(module) => module.0 as isize,
                Err(_) => 0,
            }
        });
        (handle != 0).then_some(HMODULE(handle as *mut c_void))
    }

    type RawProc = unsafe extern "system" fn() -> isize;

    fn loader_proc(name: PCSTR) -> Option<RawProc> {
        let module = loader_module()?;
        unsafe { GetProcAddress(module, name) }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "system" fn CompareBrowserVersions(
        version1: PCWSTR,
        version2: PCWSTR,
        result: *mut i32,
    ) -> i32 {
        type Fn = unsafe extern "system" fn(PCWSTR, PCWSTR, *mut i32) -> i32;
        match loader_proc(windows::core::s!("CompareBrowserVersions")) {
            Some(proc) => unsafe {
                let func: Fn = std::mem::transmute(proc);
                func(version1, version2, result)
            },
            None => E_FAIL,
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "system" fn CreateCoreWebView2Environment(handler: *mut c_void) -> i32 {
        type Fn = unsafe extern "system" fn(*mut c_void) -> i32;
        match loader_proc(windows::core::s!("CreateCoreWebView2Environment")) {
            Some(proc) => unsafe {
                let func: Fn = std::mem::transmute(proc);
                func(handler)
            },
            None => E_FAIL,
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "system" fn CreateCoreWebView2EnvironmentWithOptions(
        browser_executable_folder: PCWSTR,
        user_data_folder: PCWSTR,
        environment_options: *mut c_void,
        handler: *mut c_void,
    ) -> i32 {
        type Fn = unsafe extern "system" fn(PCWSTR, PCWSTR, *mut c_void, *mut c_void) -> i32;
        match loader_proc(windows::core::s!("CreateCoreWebView2EnvironmentWithOptions")) {
            Some(proc) => unsafe {
                let func: Fn = std::mem::transmute(proc);
                func(
                    browser_executable_folder,
                    user_data_folder,
                    environment_options,
                    handler,
                )
            },
            None => E_FAIL,
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "system" fn GetAvailableCoreWebView2BrowserVersionString(
        browser_executable_folder: PCWSTR,
        version_info: *mut PWSTR,
    ) -> i32 {
        type Fn = unsafe extern "system" fn(PCWSTR, *mut PWSTR) -> i32;
        match loader_proc(windows::core::s!(
            "GetAvailableCoreWebView2BrowserVersionString"
        )) {
            Some(proc) => unsafe {
                let func: Fn = std::mem::transmute(proc);
                func(browser_executable_folder, version_info)
            },
            None => E_FAIL,
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "system" fn GetAvailableCoreWebView2BrowserVersionStringWithOptions(
        browser_executable_folder: PCWSTR,
        environment_options: *mut c_void,
        version_info: *mut PWSTR,
    ) -> i32 {
        type Fn = unsafe extern "system" fn(PCWSTR, *mut c_void, *mut PWSTR) -> i32;
        match loader_proc(windows::core::s!(
            "GetAvailableCoreWebView2BrowserVersionStringWithOptions"
        )) {
            Some(proc) => unsafe {
                let func: Fn = std::mem::transmute(proc);
                func(browser_executable_folder, environment_options, version_info)
            },
            None => E_FAIL,
        }
    }
}
