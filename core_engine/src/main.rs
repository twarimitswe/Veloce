use clap::Parser;
use core_engine::args::EngineArgs;
use core_engine::run_download;
use serde_json::json;

// HTTP connections use async tasks. Each engine process needs only a small
// runtime pool even when several downloads run at once.
#[tokio::main(worker_threads = 2)]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = EngineArgs::parse().normalize();

    if !args.quiet {
        eprintln!("━━━ Veloce Engine ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
        let url = url::Url::parse(&args.url).ok();
        eprintln!(" 🔗 Host:      {}", url.as_ref().and_then(url::Url::host_str).unwrap_or("unknown"));
        eprintln!(" 💾 Save path: {}", args.save_path);
        eprintln!(" 🧵 Threads:   {} (ceiling, max 64)", args.threads);
        if args.max_rate > 0 {
            eprintln!(" 🔒 Rate cap:  {} B/s", args.max_rate);
        }
        if let Some(ref o) = args.origin {
            eprintln!(" 🌐 Origin:    {}", o);
        }
        eprintln!("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
    }

    if let Err(e) = run_download(args).await {
        let error = if core_engine::discover::is_connection_failure(e.as_ref()) {
            "Could not reach the download server. Check your connection and retry to continue from saved progress.".to_string()
        } else {
            e.to_string()
        };
        // Emit fatal JSON on stdout so coordinators can show discovery/merge errors
        // in the UI instead of a bare "Engine exited with code 1".
        println!(
            "{}",
            json!({
                "type": "fatal",
                "error": error,
            })
        );
        std::process::exit(1);
    }
    Ok(())
}
