fn main() {
    println!("cargo:rerun-if-changed=../build/client.html");
    // Explicit app permissions are required for custom commands invoked by
    // remote WebView2 pages. A mere core:default remote capability cannot
    // authorize these commands on current Tauri 2.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "app_update",
                "get_settings",
                "configure_server",
                "configure_shortcut",
                "set_preference",
                "manual_copy_image",
                "manual_copy_text",
                "copy_text",
                "copy_image_png",
                "clipboard_enabled",
                "receiver_diagnostic",
                "panel_action",
                "lan_begin",
                "lan_append",
                "lan_finish",
                "lan_abort",
                "lan_open_folder",
                "lan_received",
            ]),
        ),
    )
    .expect("Tauri permissions and build configuration must be valid");
}
