use std::io;
use std::path::PathBuf;

use tracing_subscriber::EnvFilter;

use legal_privacy_shield_core::host::{HostService, run_native_messaging_loop};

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

    let data_dir = std::env::var_os("LPS_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| exe_dir.join("data"));
    let models_dir = std::env::var_os("LPS_MODELS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| exe_dir.join("models"));

    let service = match HostService::open_default(&data_dir, &models_dir) {
        Ok(svc) => svc,
        Err(err) => {
            tracing::error!("Failed to initialize Legal Privacy Shield host: {err}");
            std::process::exit(1);
        }
    };

    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();

    if let Err(err) = run_native_messaging_loop(&service, &mut stdin, &mut stdout) {
        tracing::error!("Native Messaging loop terminated with error: {err}");
        std::process::exit(1);
    }
}
