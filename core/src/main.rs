use std::io;
use std::path::PathBuf;
use std::sync::Arc;

use tracing_subscriber::EnvFilter;

use legal_privacy_shield_core::host::{HostService, run_concurrent_native_messaging_loop};
use legal_privacy_shield_core::paths::resolve_app_dir;

#[tokio::main]
async fn main() {
    // Log strictly to stderr so stdout remains 100% dedicated to Chrome Native Messaging frames.
    tracing_subscriber::fmt()
        .with_writer(io::stderr)
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn")),
        )
        .with_ansi(false)
        .init();

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."));

    let data_dir = resolve_app_dir("LPS_DATA_DIR", "data", &exe_dir);
    let models_dir = resolve_app_dir("LPS_MODELS_DIR", "models", &exe_dir);

    let service = match HostService::open_default(&data_dir, &models_dir) {
        Ok(svc) => Arc::new(svc),
        Err(err) => {
            tracing::error!("Failed to initialize Legal Privacy Shield host: {err}");
            std::process::exit(1);
        }
    };

    let mut stdin = io::stdin().lock();
    let stdout = io::stdout();

    if let Err(err) = run_concurrent_native_messaging_loop(service, &mut stdin, stdout) {
        tracing::error!("Native Messaging loop terminated with error: {err}");
        std::process::exit(1);
    }
}
