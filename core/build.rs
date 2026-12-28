use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn resolve_commit_sha() -> String {
    if let Ok(output) = Command::new("git")
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        && output.status.success()
    {
        let sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !sha.is_empty() {
            return sha;
        }
    }
    if let Ok(gh_sha) = std::env::var("GITHUB_SHA") {
        let trimmed = gh_sha.trim();
        if trimmed.len() >= 7 {
            return trimmed[..7].to_string();
        }
    }
    "unknown".to_string()
}

/// Converts days since 1970-01-01 to (year, month, day) in the proleptic Gregorian calendar.
/// Algorithm by Howard Hinnant.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = y + if m <= 2 { 1 } else { 0 };
    (y, m as u32, d as u32)
}

fn format_utc_now() -> String {
    let secs = std::env::var("SOURCE_DATE_EPOCH")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        });
    let days = (secs / 86_400) as i64;
    let secs_of_day = secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02} UTC")
}

fn main() {
    let git_head = Path::new("../.git/HEAD");
    if git_head.exists() {
        println!("cargo:rerun-if-changed=../.git/HEAD");
        if let Ok(contents) = std::fs::read_to_string(git_head)
            && let Some(ref_path) = contents.trim().strip_prefix("ref: ")
        {
            let target = Path::new("../.git").join(ref_path.trim());
            if target.exists() {
                println!("cargo:rerun-if-changed={}", target.display());
            }
        }
    }
    let git_packed = Path::new("../.git/packed-refs");
    if git_packed.exists() {
        println!("cargo:rerun-if-changed=../.git/packed-refs");
    }
    println!("cargo:rerun-if-env-changed=GITHUB_SHA");
    println!("cargo:rerun-if-env-changed=SOURCE_DATE_EPOCH");

    let commit = resolve_commit_sha();
    let build_time = format_utc_now();

    println!("cargo:rustc-env=SUBROSA_BUILD_COMMIT={commit}");
    println!("cargo:rustc-env=SUBROSA_BUILD_TIME={build_time}");
}
