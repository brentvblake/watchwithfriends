//! Embed the program icon on Windows.
//!
//! Without this the Start Menu and taskbar show a generic placeholder,
//! because a `.exe` carries its icon as a resource rather than taking it from
//! anything at runtime. Linux solves the same problem a different way, with a
//! file on disk referenced by the desktop entry - see `--export-icon`.
//!
//! Does nothing anywhere else, so the build is unaffected on Linux and macOS.

fn main() {
    println!("cargo:rerun-if-changed=icon.ico");

    #[cfg(target_os = "windows")]
    {
        let mut resource = winresource::WindowsResource::new();
        resource.set_icon("icon.ico");
        resource.set("FileDescription", "Watch videos together, in sync");
        resource.set("ProductName", "Watch Party");

        if let Err(err) = resource.compile() {
            // Not fatal: a missing icon is a cosmetic problem, and refusing
            // to build over it would be worse than shipping without one.
            println!("cargo:warning=could not embed the icon: {err}");
        }
    }
}
