use std::{
    io::{self, BufRead, BufReader},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

pub const ORIGIN: &str = "http://127.0.0.1:4318";

pub fn reopen(socket: &Path) -> io::Result<String> {
    let code = reqwest::blocking::Client::builder()
        .unix_socket(socket.to_owned())
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()
        .and_then(|client| client.post("http://localhost/open").send())
        .and_then(|response| response.error_for_status())
        .and_then(|response| response.text())
        .map_err(io::Error::other)?;
    if code.len() != 64 || !code.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(io::Error::other("Unexpected collector response"));
    }
    Ok(code)
}

pub struct Collector(Child);

impl Collector {
    pub fn connect(socket: &Path, binary: &Path) -> io::Result<(Option<Self>, String)> {
        if socket.exists()
            && let Ok(code) = reopen(socket)
        {
            return Ok((None, code));
        }
        let mut command = Command::new(binary);
        command.args(include_str!("../../collector.args").lines());
        let (collector, code) = Self::start(command, ORIGIN)?;
        Ok((Some(collector), code))
    }

    fn start(mut command: Command, origin: &str) -> io::Result<(Self, String)> {
        let code = hex::encode(rand::random::<[u8; 32]>());
        let mut collector = Self(
            command
                .env("TRACELOCAL_LAUNCH_CODE", &code)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .spawn()?,
        );
        // Wait for this child to bind both listeners, not just for a response on port 4318.
        let stdout = collector.0.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut lines = BufReader::new(stdout).lines();
            let _ = tx.send(lines.next());
            for line in lines {
                if line.is_err() {
                    break;
                }
            }
        });
        match rx.recv_timeout(Duration::from_secs(20)) {
            Ok(Some(Ok(line))) if line.starts_with(&format!("TraceLocal {origin} | ")) => {
                Ok((collector, code))
            }
            _ => Err(io::Error::other(
                "Could not start TraceLocal. Check that ports 4317 and 4318 are free and the trace database is accessible.",
            )),
        }
    }
}

impl Drop for Collector {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(None)) {
            return;
        }

        // The unreaped child owns this PID. SIGTERM lets it drain queued writes.
        unsafe { libc::kill(self.0.id() as libc::pid_t, libc::SIGTERM) };
        let deadline = Instant::now() + Duration::from_secs(15);
        while matches!(self.0.try_wait(), Ok(None)) {
            if Instant::now() >= deadline {
                let _ = self.0.kill();
                let _ = self.0.wait();
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, net::TcpListener, os::unix::net::UnixListener};

    #[test]
    fn attach_uses_the_private_socket_without_launching_a_second_collector() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("open.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&stream).lines();
            assert_eq!(reader.next().unwrap().unwrap(), "POST /open HTTP/1.1");
            while !reader.next().unwrap().unwrap().is_empty() {}
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 64\r\n\r\n{}",
                "a".repeat(64)
            )
            .unwrap();
        });
        let (owned, code) = Collector::connect(&socket, &dir.path().join("missing")).unwrap();
        assert!(owned.is_none());
        assert_eq!(code, "a".repeat(64));
        server.join().unwrap();
    }

    #[test]
    fn owned_collector_accepts_one_launch_and_stops_on_quit() {
        let dir = tempfile::tempdir().unwrap();
        let address = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let origin = format!("http://{address}");
        let mut command = Command::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/binaries/tracelocal-",
            env!("TAURI_ENV_TARGET_TRIPLE")
        ));
        command
            .arg("--db")
            .arg(dir.path().join("test.sqlite"))
            .args([
                "--grpc-port",
                "0",
                "--http-port",
                &address.port().to_string(),
            ]);
        let (collector, code) = Collector::start(command, &origin).unwrap();
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .build()
            .unwrap();
        let sign_in = || {
            client
                .post(format!("{origin}/api/v1/launch"))
                .header("x-tracelocal-launch", &code)
                .send()
                .unwrap()
                .status()
        };
        assert_eq!(sign_in(), 200);
        assert_eq!(sign_in(), 401);
        drop(collector);
        assert!(std::net::TcpStream::connect(address).is_err());
    }
}
