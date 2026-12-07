use open_notebook_core::{AppState, api, workspace_backup};
use std::{path::PathBuf, process::ExitCode};

mod document_worker;

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    let result = match (
        args.next().as_deref(),
        args.next().as_deref(),
        args.next().as_deref(),
    ) {
        (Some("--extract-document"), Some(extension), None) => document_worker::run(&extension),
        (Some("--mcp"), Some("--data-dir"), Some(path)) => {
            open_notebook_core::run_mcp(&PathBuf::from(path))
        }
        (Some("--workspace-backup"), Some(directory), Some(archive)) => {
            workspace_backup::export(&PathBuf::from(directory), &PathBuf::from(archive))
        }
        (Some("--workspace-unpack"), Some(archive), Some(staging)) => {
            workspace_backup::unpack(&PathBuf::from(archive), &PathBuf::from(staging))
        }
        (Some("--data-dir"), Some(path), None) => run_server(PathBuf::from(path)),
        (Some("--version"), None, None) => {
            println!("open-notebook-core {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => Err(
            "Usage: open-notebook-core --data-dir <absolute-directory> | --mcp --data-dir <absolute-directory>"
                .into(),
        ),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
#[tokio::main]
async fn run_server(data_dir: PathBuf) -> std::result::Result<(), Box<dyn std::error::Error>> {
    if !data_dir.is_absolute() {
        return Err("--data-dir must be an absolute path".into());
    }
    std::fs::create_dir_all(&data_dir)?;
    let token = std::env::var("ON_SESSION_TOKEN").map_err(|_| "ON_SESSION_TOKEN is required")?;
    let state = AppState::open(&data_dir.join("notebook.sqlite3"), token)?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    println!("{}", serde_json::json!({"event":"ready", "port":port}));
    use std::io::Write;
    std::io::stdout().flush()?;
    axum::serve(listener, api::router(state))
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

/// stdin is a lifetime pipe held by Electron. EOF means its owner exited, even
/// after a crash. A detached std reader avoids Tokio stdin's uncancellable
/// blocking read holding runtime shutdown open on SIGTERM or Ctrl-C.
async fn shutdown_signal() {
    let (send_eof, eof) = tokio::sync::oneshot::channel::<()>();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut stdin = std::io::stdin().lock();
        let mut buffer = [0u8; 256];
        loop {
            match stdin.read(&mut buffer) {
                Ok(0) => break,
                Ok(_) => continue,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = send_eof.send(());
    });
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = eof => {},
        _ = tokio::signal::ctrl_c() => {},
        _ = terminate => {},
    }
}
