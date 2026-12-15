fn main() {
    #[cfg(windows)]
    {
        let mut resource = winresource::WindowsResource::new();
        resource.set_icon("app.ico");
        if let Err(error) = resource.compile() {
            eprintln!("icon resource: {error}");
        }
    }
}
