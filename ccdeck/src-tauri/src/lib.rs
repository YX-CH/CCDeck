mod claude;
mod features;
mod files;
mod git;
mod github;
mod history;
mod live;
mod memory;
mod micu;
mod net;
#[cfg(desktop)]
mod pty;
#[cfg(mobile)]
#[path = "pty_mobile.rs"]
mod pty;
mod prefs;
mod project;
mod remote;
mod rpc;
mod settings;
mod transfer;
mod update;

use tauri::Manager;

/// Passed by the launch-at-login entry so the app starts out of the way.
#[cfg(desktop)]
const MINIMIZED_FLAG: &str = "--minimized";

/// The material the system draws behind the window: "mica" on Windows 11,
/// "none" elsewhere. The page only gives up its opaque background for "mica",
/// so a system without it shows the plain window colour instead of a hole.
#[tauri::command]
fn window_material() -> &'static str {
    if material::mica_supported() {
        "mica"
    } else {
        "none"
    }
}

#[cfg(windows)]
mod material {
    /// First Windows 11 build; Mica does not exist before it.
    const FIRST_MICA_BUILD: u32 = 22000;

    #[repr(C)]
    struct OsVersionInfo {
        size: u32,
        major: u32,
        minor: u32,
        build: u32,
        platform: u32,
        service_pack: [u16; 128],
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(info: *mut OsVersionInfo) -> i32;
    }

    pub fn mica_supported() -> bool {
        let mut info = OsVersionInfo {
            size: std::mem::size_of::<OsVersionInfo>() as u32,
            major: 0,
            minor: 0,
            build: 0,
            platform: 0,
            service_pack: [0; 128],
        };
        // SAFETY: `info` is a correctly sized OSVERSIONINFOW that outlives the call.
        unsafe { RtlGetVersion(&mut info) == 0 && info.build >= FIRST_MICA_BUILD }
    }
}

#[cfg(not(windows))]
mod material {
    pub fn mica_supported() -> bool {
        false
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // Feature pages are served from <project>/.ccdeck/features over this
        // protocol; the bridge in every page calls back into the window.
        .register_uri_scheme_protocol("ccdeck", |ctx, request| {
            features::serve(ctx.app_handle(), request)
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        Some(vec![MINIMIZED_FLAG]),
    ));
    builder
        .manage(claude::Sessions::default())
        .manage(pty::Ptys::default())
        .manage(claude::OwnedPids::default())
        .manage(features::Roots::default())
        .manage(features::Execs::default())
        .manage(prefs::Prefs::default())
        .manage(transfer::Transfers::default())
        .setup(|app| {
            rpc::init(app.handle());
            let data_dir = rpc::data_dir(app.handle());
            let settings = settings::Settings::new(data_dir.clone());
            settings.apply();
            app.manage(settings);
            let micu = micu::Micu::new(app.handle(), data_dir);
            // A phone runs no sessions and signs in to no relay; it shows the
            // balance of the device it is connected to.
            #[cfg(desktop)]
            micu.start_monitor();
            app.manage(micu);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            window_material,
            claude::claude_start,
            claude::claude_attach,
            claude::claude_send,
            claude::claude_stop,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
            history::list_sessions,
            history::session_delete,
            history::project_remove,
            history::transcript_tail,
            live::live_sessions,
            live::live_terminate,
            files::files_list,
            files::files_open,
            files::files_reveal,
            project::skills_list,
            project::skill_read,
            project::mcp_list,
            project::mcp_save,
            project::mcp_delete,
            project::mcp_set_enabled,
            transfer::transfer_export,
            transfer::transfer_import,
            transfer::transfer_jobs,
            transfer::transfer_dismiss,
            prefs::prefs_load,
            prefs::prefs_remember_session,
            prefs::prefs_remember_choice,
            prefs::prefs_adopt,
            settings::claude_probe,
            settings::settings_set_claude_path,
            settings::git_probe,
            settings::settings_set_git_path,
            settings::settings_get,
            settings::settings_set_auto_update,
            git::git_status,
            git::git_init,
            git::git_diff,
            git::git_stage,
            git::git_commit,
            git::git_untrack_ai,
            git::git_set_identity,
            git::git_branches,
            git::git_switch,
            git::git_log,
            git::git_push,
            git::git_pull,
            git::git_clone,
            git::git_account,
            git::git_publish,
            git::git_release,
            update::update_check,
            update::update_install,
            memory::memory_list,
            memory::memory_read,
            memory::memory_write,
            memory::memory_delete,
            features::feature_scan,
            features::feature_open,
            features::feature_export,
            features::feature_cache_write,
            features::feature_mount,
            features::feature_read_text,
            features::feature_write_text,
            features::feature_list_dir,
            features::feature_open_path,
            features::feature_exec,
            features::feature_exec_kill,
            rpc::remote_status,
            rpc::remote_set_enabled,
            rpc::remote_set_pairing,
            rpc::remote_answer,
            rpc::remote_forget,
            rpc::remote_forget_host,
            rpc::remote_connect,
            rpc::remote_disconnect,
            rpc::remote_call,
            rpc::remote_wake,
            rpc::remote_open_firewall,
            rpc::remote_login,
            rpc::remote_login_cancel,
            rpc::remote_logout,
            rpc::remote_sync,
            micu::micu_status,
            micu::micu_login,
            micu::micu_set_token,
            micu::micu_refresh,
            micu::micu_logout,
            micu::micu_set_alert,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            // Launched at login: start out of the way.
            #[cfg(desktop)]
            if matches!(_event, tauri::RunEvent::Ready)
                && std::env::args().any(|arg| arg == MINIMIZED_FLAG)
            {
                if let Some(window) = _app.get_webview_window("main") {
                    let _ = window.minimize();
                }
            }
        });
}
