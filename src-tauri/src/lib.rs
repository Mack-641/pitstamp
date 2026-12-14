use std::path::{Path, PathBuf};
use std::sync::Mutex;

use percent_encoding::percent_decode_str;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

/// Files the OS asked us to open (command-line arguments, or "Open with" on macOS).
struct OpenedFiles(Mutex<Vec<String>>);

/// The only files the window may read or write: ones the user picked in a
/// native dialog, dropped on the window, or handed over by the OS ("Open
/// with", command line). The web content can never add to this list itself,
/// so even a compromised page cannot reach other files on the disk.
/// The most recent ones are remembered so the "recent files" list keeps working.
#[derive(Default)]
struct Approved {
    paths: Vec<PathBuf>,
    store: Option<PathBuf>,
}

const MAX_APPROVED: usize = 50;
const NOT_APPROVED: &str =
    "This file was not chosen in this app. Open it with Open, drag and drop, or \"Open with\".";

fn approve(app: &AppHandle, path: &Path) {
    let state = app.state::<Mutex<Approved>>();
    let mut approved = state.lock().unwrap();
    approved.paths.retain(|p| p != path);
    approved.paths.push(path.to_path_buf());
    let extra = approved.paths.len().saturating_sub(MAX_APPROVED);
    approved.paths.drain(..extra);
    if let Some(store) = &approved.store {
        let lines: Vec<String> = approved
            .paths
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        let _ = std::fs::write(store, lines.join("\n"));
    }
}

fn ensure_approved(app: &AppHandle, path: &Path) -> Result<(), String> {
    let state = app.state::<Mutex<Approved>>();
    let approved = state.lock().unwrap();
    if approved.paths.iter().any(|p| p == path) {
        Ok(())
    } else {
        Err(NOT_APPROVED.into())
    }
}

fn ensure_pdf(path: &Path) -> Result<(), String> {
    let is_pdf = path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
    if is_pdf {
        Ok(())
    } else {
        Err("Only .pdf files can be opened or saved".into())
    }
}

/// Returns (and clears) the files queued to be opened at startup.
#[tauri::command]
fn opened_files(state: tauri::State<'_, OpenedFiles>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

/// Shows the native Open dialog and approves the chosen file.
#[tauri::command]
async fn pick_open(app: AppHandle, window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Open a PDF")
        .add_filter("PDF documents (*.pdf)", &["pdf", "PDF"])
        .blocking_pick_file();
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else {
        return Ok(None);
    };
    ensure_pdf(&path)?;
    approve(&app, &path);
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Shows the native Save dialog and approves the chosen destination.
#[tauri::command]
async fn pick_save(
    app: AppHandle,
    window: tauri::WebviewWindow,
    name: String,
) -> Result<Option<String>, String> {
    // Only the file name is taken from the page, never a folder.
    let name = Path::new(&name)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "document.pdf".into());
    let picked = app
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("PDF", &["pdf"])
        .set_file_name(name)
        .blocking_save_file();
    let Some(mut path) = picked.and_then(|p| p.into_path().ok()) else {
        return Ok(None);
    };
    if ensure_pdf(&path).is_err() {
        let mut with_ext = path.into_os_string();
        with_ext.push(".pdf");
        path = PathBuf::from(with_ext);
    }
    approve(&app, &path);
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Reads a PDF and returns its bytes as an ArrayBuffer (no JSON overhead).
#[tauri::command]
fn read_file(app: AppHandle, path: String) -> Result<Response, String> {
    let path = PathBuf::from(path);
    ensure_pdf(&path)?;
    ensure_approved(&app, &path)?;
    std::fs::read(&path)
        .map(Response::new)
        .map_err(|e| format!("Could not read {}: {e}", path.display()))
}

/// Writes the raw request body to the path given in the `x-path` header
/// (percent-encoded). Writes to a temp file first, then renames, so a failed
/// save never leaves a half-written PDF behind.
#[tauri::command]
fn write_file(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Expected a binary request body".into());
    };
    let encoded = request
        .headers()
        .get("x-path")
        .and_then(|v| v.to_str().ok())
        .ok_or("Missing x-path header")?;
    let decoded = percent_decode_str(encoded)
        .decode_utf8()
        .map_err(|e| e.to_string())?;
    let path = PathBuf::from(decoded.into_owned());
    ensure_pdf(&path)?;
    ensure_approved(&app, &path)?;
    if !data.starts_with(b"%PDF-") {
        return Err("Refusing to write something that is not a PDF".into());
    }

    let mut tmp = path.clone().into_os_string();
    tmp.push(".pitstamp-tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, data).map_err(|e| format!("Could not write file: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not save {}: {e}", path.display())
    })
}

/// The window only ever shows the bundled app: any attempt to navigate it
/// somewhere else (a link in a PDF, a redirect) is refused.
fn is_app_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "about" => true,
        "http" | "https" => {
            let host = url.host_str();
            // The dev server is only trusted in debug builds.
            host == Some("tauri.localhost") || (cfg!(debug_assertions) && host == Some("localhost"))
        }
        _ => false,
    }
}

pub fn run() {
    let initial: Vec<String> = std::env::args()
        .skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .collect();

    tauri::Builder::default()
        // Must be registered first: a second launch hands its files to the
        // running window (which opens them as tabs) and exits.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let paths: Vec<String> = argv
                .iter()
                .skip(1)
                .filter(|arg| !arg.starts_with('-'))
                .map(|arg| {
                    let path = Path::new(arg);
                    if path.is_absolute() {
                        arg.clone()
                    } else {
                        Path::new(&cwd).join(path).to_string_lossy().into_owned()
                    }
                })
                .collect();
            for path in &paths {
                approve(app, Path::new(path));
            }
            if !paths.is_empty() {
                let _ = app.emit("opened", paths);
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("navigation-guard")
                .on_navigation(|_webview, url| is_app_url(url))
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(OpenedFiles(Mutex::new(initial.clone())))
        .manage(Mutex::new(Approved::default()))
        .setup(move |app| {
            let handle = app.handle();
            if let Ok(dir) = handle.path().app_data_dir() {
                let _ = std::fs::create_dir_all(&dir);
                let store = dir.join("approved-files.txt");
                let remembered = std::fs::read_to_string(&store).unwrap_or_default();
                let state = handle.state::<Mutex<Approved>>();
                let mut approved = state.lock().unwrap();
                approved.paths = remembered
                    .lines()
                    .filter(|l| !l.is_empty())
                    .map(PathBuf::from)
                    .collect();
                approved.store = Some(store);
            }
            for path in &initial {
                approve(handle, Path::new(path));
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Files dropped on the window were chosen by the user.
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                for path in paths {
                    approve(window.app_handle(), path);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            opened_files,
            pick_open,
            pick_save,
            read_file,
            write_file
        ])
        .build(tauri::generate_context!())
        .expect("error while building the app")
        .run(|_app, _event| {
            // macOS delivers "Open with" / double-clicked files as an event.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                let paths: Vec<String> = urls
                    .iter()
                    .filter_map(|url| url.to_file_path().ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                for path in &paths {
                    approve(_app, Path::new(path));
                }
                _app.state::<OpenedFiles>()
                    .0
                    .lock()
                    .unwrap()
                    .extend(paths.clone());
                let _ = _app.emit("opened", paths);
            }
        });
}
