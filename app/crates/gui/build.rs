use std::{collections::HashMap, path::PathBuf};

fn main() {
    // The widgets, shell and tokens of the kit. With the real kit this line is `nuk_build::...`.
    let kit = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("kit");
    let config = slint_build::CompilerConfiguration::new()
        .with_style("fluent-dark".into())
        .with_library_paths(HashMap::from([("nuk".to_string(), kit)]));
    slint_build::compile_with_config("ui/main.slint", config).expect("slint compile failed");
}
