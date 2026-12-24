//! Builds the icon (and the version) into the exe: the shortcuts, the taskbar and the notices show it.

fn main() {
    println!("cargo:rerun-if-changed=assets/icon.ico");
    if std::env::var_os("CARGO_CFG_WINDOWS").is_some() {
        // The id is 1: `platform::shell` and the window load it by that.
        winresource::WindowsResource::new()
            .set_icon("assets/icon.ico")
            .compile()
            .expect("rc.exe of the Windows SDK builds the icon into the exe");
    }
}
