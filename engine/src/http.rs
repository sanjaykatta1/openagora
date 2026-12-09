//! A small HTTP/1.1 client for apps on this computer. It only ever talks to
//! 127.0.0.1, so it needs no TLS, which keeps the engine one static binary.

use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};

const MAX_IDLE_STREAMS: usize = 4;
const IDLE_TTL: Duration = Duration::from_secs(4);

#[derive(Debug)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn json(&self) -> Result<serde_json::Value> {
        serde_json::from_slice(&self.body).context("the response is not JSON")
    }
}

#[derive(Debug)]
struct PooledStream {
    reader: BufReader<TcpStream>,
    last_used: Instant,
}

/// Pooled HTTP/1.1 keep-alive connections to a single port on `127.0.0.1`.
#[derive(Debug)]
pub struct KeepAlive {
    port: u16,
    idle: Mutex<Vec<PooledStream>>,
}

impl KeepAlive {
    pub fn new(port: u16) -> Self {
        Self {
            port,
            idle: Mutex::new(Vec::new()),
        }
    }

    pub fn request(
        &self,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<Response> {
        let payload = build_request(method, self.port, path, "keep-alive", headers, body);
        let idempotent = method.eq_ignore_ascii_case("GET") || method.eq_ignore_ascii_case("HEAD");
        while let Some(pooled) = self.pop_fresh_stream() {
            let mut reader = pooled.reader;
            if !stream_healthy(&reader) {
                continue;
            }
            match send_on_stream(&mut reader, method, &payload, timeout, idempotent) {
                Ok((response, keep)) => {
                    if keep {
                        self.return_stream(reader);
                    }
                    return Ok(response);
                }
                Err(AttemptError::StaleBeforeSend | AttemptError::Stale) if idempotent => continue,
                Err(AttemptError::StaleBeforeSend | AttemptError::Stale) => {
                    bail!("incomplete HTTP response")
                }
                Err(AttemptError::Failed(err)) => return Err(err),
            }
        }
        let mut reader = BufReader::new(connect_stream(self.port, timeout)?);
        let (response, keep) = match send_on_stream(&mut reader, method, &payload, timeout, false) {
            Ok(ok) => ok,
            Err(AttemptError::Stale | AttemptError::StaleBeforeSend) => {
                bail!("incomplete HTTP response")
            }
            Err(AttemptError::Failed(err)) => return Err(err),
        };
        if keep {
            self.return_stream(reader);
        }
        Ok(response)
    }

    fn pop_fresh_stream(&self) -> Option<PooledStream> {
        let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        idle.retain(|entry| now.saturating_duration_since(entry.last_used) < IDLE_TTL);
        idle.pop()
    }

    fn return_stream(&self, reader: BufReader<TcpStream>) {
        let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        idle.retain(|entry| now.saturating_duration_since(entry.last_used) < IDLE_TTL);
        if idle.len() < MAX_IDLE_STREAMS {
            idle.push(PooledStream {
                reader,
                last_used: now,
            });
        }
    }
}

/// Checks via a non-blocking peek that an idle keep-alive socket hasn't already
/// received EOF (`FIN`) or extra bytes before we write a non-idempotent request.
fn stream_healthy(reader: &BufReader<TcpStream>) -> bool {
    if !reader.buffer().is_empty() {
        return false;
    }
    let stream = reader.get_ref();
    if stream.set_nonblocking(true).is_err() {
        return false;
    }
    let mut probe = [0u8; 1];
    let ok = matches!(stream.peek(&mut probe), Err(ref e) if e.kind() == ErrorKind::WouldBlock);
    let _ = stream.set_nonblocking(false);
    ok
}

fn connect_stream(port: u16, timeout: Duration) -> Result<TcpStream> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, timeout)
        .with_context(|| format!("connecting to 127.0.0.1:{port}"))
}

fn build_request(
    method: &str,
    port: u16,
    path: &str,
    connection: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
) -> Vec<u8> {
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: {connection}\r\n"
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    if let Some(body) = body {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("\r\n");
    let mut out = head.into_bytes();
    if let Some(body) = body {
        out.extend_from_slice(body);
    }
    out
}

enum AttemptError {
    StaleBeforeSend,
    Stale,
    Failed(anyhow::Error),
}

fn send_on_stream(
    reader: &mut BufReader<TcpStream>,
    method: &str,
    payload: &[u8],
    timeout: Duration,
    reused: bool,
) -> std::result::Result<(Response, bool), AttemptError> {
    {
        let stream = reader.get_ref();
        if let Err(err) = stream
            .set_read_timeout(Some(timeout))
            .and_then(|_| stream.set_write_timeout(Some(timeout)))
        {
            return Err(if reused {
                AttemptError::StaleBeforeSend
            } else {
                AttemptError::Failed(err.into())
            });
        }
    }
    if let Err(err) = reader.get_mut().write_all(payload) {
        return Err(if reused {
            AttemptError::StaleBeforeSend
        } else {
            AttemptError::Failed(err.into())
        });
    }
    read_response(reader, method, reused)
}

fn is_stale_io(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        ErrorKind::ConnectionReset
            | ErrorKind::BrokenPipe
            | ErrorKind::ConnectionAborted
            | ErrorKind::UnexpectedEof
    )
}

fn header_has_token(headers: &[(String, String)], name: &str, token: &str) -> bool {
    headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case(name))
        .flat_map(|(_, v)| v.split(','))
        .any(|part| part.trim().eq_ignore_ascii_case(token))
}

fn read_response(
    reader: &mut BufReader<TcpStream>,
    method: &str,
    reused: bool,
) -> std::result::Result<(Response, bool), AttemptError> {
    let mut status_line = String::new();
    match reader.read_line(&mut status_line) {
        Ok(0) => {
            return Err(if reused {
                AttemptError::Stale
            } else {
                AttemptError::Failed(anyhow::anyhow!("incomplete HTTP response"))
            });
        }
        Ok(_) => {}
        Err(err) if reused && is_stale_io(&err) => return Err(AttemptError::Stale),
        Err(err) => return Err(AttemptError::Failed(err.into())),
    }
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .ok_or_else(|| AttemptError::Failed(anyhow::anyhow!("bad HTTP status line")))?;

    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| AttemptError::Failed(e.into()))?;
        if n == 0 {
            return Err(AttemptError::Failed(anyhow::anyhow!(
                "incomplete HTTP response"
            )));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }

    let is_http10 = status_line.starts_with("HTTP/1.0");
    let close_requested = header_has_token(&headers, "Connection", "close")
        || (is_http10 && !header_has_token(&headers, "Connection", "keep-alive"));
    let mut response = Response {
        status,
        headers,
        body: Vec::new(),
    };

    let no_body = method.eq_ignore_ascii_case("HEAD")
        || status == 204
        || status == 304
        || (100..200).contains(&status);
    let mut keep_alive = !close_requested;
    if no_body {
        return Ok((response, keep_alive));
    }

    if response
        .header("Transfer-Encoding")
        .is_some_and(|v| v.eq_ignore_ascii_case("chunked"))
    {
        response.body = read_chunked(reader).map_err(AttemptError::Failed)?;
    } else if let Some(length) = response
        .header("Content-Length")
        .and_then(|v| v.parse::<usize>().ok())
    {
        let mut body = vec![0u8; length];
        reader
            .read_exact(&mut body)
            .map_err(|e| AttemptError::Failed(e.into()))?;
        response.body = body;
    } else {
        reader
            .read_to_end(&mut response.body)
            .map_err(|e| AttemptError::Failed(e.into()))?;
        keep_alive = false;
    }

    Ok((response, keep_alive))
}

fn read_chunked(reader: &mut BufReader<TcpStream>) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        if reader.read_line(&mut size_line)? == 0 {
            bail!("bad chunked body");
        }
        let size_text = size_line.trim_end_matches(['\r', '\n']);
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16)
            .context("bad chunk size")?;
        if size == 0 {
            loop {
                let mut trailer = String::new();
                if reader.read_line(&mut trailer)? == 0
                    || trailer.trim_end_matches(['\r', '\n']).is_empty()
                {
                    break;
                }
            }
            return Ok(out);
        }
        let start = out.len();
        out.resize(start + size, 0);
        reader.read_exact(&mut out[start..start + size])?;
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf)?;
        if &crlf != b"\r\n" {
            bail!("truncated chunked body");
        }
    }
}

/// Sends one request to `127.0.0.1:port` and reads the whole response.
pub fn request(
    method: &str,
    port: u16,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<Response> {
    let mut reader = BufReader::new(connect_stream(port, timeout)?);
    let payload = build_request(method, port, path, "close", headers, body);
    match send_on_stream(&mut reader, method, &payload, timeout, false) {
        Ok((response, _)) => Ok(response),
        Err(AttemptError::StaleBeforeSend | AttemptError::Stale) => {
            bail!("incomplete HTTP response")
        }
        Err(AttemptError::Failed(err)) => Err(err),
    }
}

/// GETs a JSON document from a local app; None if it isn't answering.
pub fn get_json(port: u16, path: &str) -> Option<serde_json::Value> {
    let response = request(
        "GET",
        port,
        path,
        &[("Accept", "application/json")],
        None,
        Duration::from_secs(2),
    )
    .ok()?;
    (response.status == 200).then(|| response.json().ok())?
}

#[cfg(test)]
fn parse(raw: &[u8]) -> Result<Response> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .context("incomplete HTTP response")?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .context("bad HTTP status line")?;
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect();
    let mut response = Response {
        status,
        headers,
        body: Vec::new(),
    };
    let rest = &raw[split + 4..];
    response.body = if response
        .header("Transfer-Encoding")
        .is_some_and(|v| v.eq_ignore_ascii_case("chunked"))
    {
        dechunk(rest)?
    } else if let Some(length) = response
        .header("Content-Length")
        .and_then(|v| v.parse::<usize>().ok())
    {
        rest[..length.min(rest.len())].to_vec()
    } else {
        rest.to_vec()
    };
    Ok(response)
}

#[cfg(test)]
fn dechunk(mut data: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = data
            .windows(2)
            .position(|w| w == b"\r\n")
            .context("bad chunked body")?;
        let size_text = String::from_utf8_lossy(&data[..line_end]);
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16)
            .context("bad chunk size")?;
        data = &data[line_end + 2..];
        if size == 0 {
            return Ok(out);
        }
        if data.len() < size {
            bail!("truncated chunked body");
        }
        out.extend_from_slice(&data[..size]);
        data = data.get(size + 2..).unwrap_or_default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn parses_plain_and_chunked_responses() {
        let plain = parse(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi").unwrap();
        assert_eq!((plain.status, plain.body.as_slice()), (200, &b"hi"[..]));
        let chunked = parse(
            b"HTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n",
        )
        .unwrap();
        assert_eq!(chunked.status, 201);
        assert_eq!(chunked.body, b"Wikipedia");
        assert_eq!(chunked.header("transfer-encoding"), Some("chunked"));
    }

    #[test]
    fn keep_alive_reuses_and_reconnects_stale_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let connections = Arc::new(AtomicUsize::new(0));
        let connections_bg = Arc::clone(&connections);
        let (dropped_tx, dropped_rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            // Connection 1 handles two requests, then cleanly closes while idle.
            let (mut s1, _) = listener.accept().unwrap();
            connections_bg.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 4096];
            for body in ["one", "two"] {
                let n = s1.read(&mut buf).unwrap();
                assert!(n > 0);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                s1.write_all(resp.as_bytes()).unwrap();
            }
            drop(s1);
            let _ = dropped_tx.send(());

            // Connection 2 handles third request after pre-flight peek detects FIN.
            let (mut s2, _) = listener.accept().unwrap();
            connections_bg.fetch_add(1, Ordering::SeqCst);
            let _ = s2.read(&mut buf).unwrap();
            s2.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nthree\r\n0\r\n\r\n",
            )
            .unwrap();
        });

        let client = KeepAlive::new(port);
        let r1 = client
            .request("POST", "/mcp", &[], Some(b"a"), Duration::from_secs(2))
            .unwrap();
        let r2 = client
            .request("POST", "/mcp", &[], Some(b"b"), Duration::from_secs(2))
            .unwrap();
        dropped_rx.recv().unwrap();
        // Wait until the loopback FIN arrives in the socket buffer so pre-write
        // peek catches the idle close before sending a non-idempotent POST.
        let mut waited = false;
        for _ in 0..50 {
            if let Ok(idle) = client.idle.lock() {
                if let Some(pooled) = idle.last() {
                    if !stream_healthy(&pooled.reader) {
                        waited = true;
                        break;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        assert!(waited, "expected FIN on idle loopback socket");
        let r3 = client
            .request("POST", "/mcp", &[], Some(b"c"), Duration::from_secs(2))
            .unwrap();
        assert_eq!(r1.body, b"one");
        assert_eq!(r2.body, b"two");
        assert_eq!(r3.body, b"three");
        assert_eq!(connections.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn keep_alive_retries_get_on_eof_but_not_post_after_write() {
        // Non-idempotent POST must not retry if the server received the request and dropped.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let post_attempts = Arc::new(AtomicUsize::new(0));
        let post_attempts_bg = Arc::clone(&post_attempts);
        std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = s1.read(&mut buf).unwrap();
            s1.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .unwrap();
            if s1.read(&mut buf).unwrap_or(0) > 0 {
                post_attempts_bg.fetch_add(1, Ordering::SeqCst);
            }
            drop(s1);
        });
        let post_client = KeepAlive::new(port);
        assert_eq!(
            post_client
                .request("POST", "/warm", &[], Some(b"1"), Duration::from_secs(2))
                .unwrap()
                .status,
            200
        );
        assert!(
            post_client
                .request("POST", "/mutate", &[], Some(b"2"), Duration::from_secs(2))
                .is_err()
        );
        assert_eq!(post_attempts.load(Ordering::SeqCst), 1);

        // Idempotent GET retries cleanly when a kept-alive connection drops mid-flight.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let connections = Arc::new(AtomicUsize::new(0));
        let connections_bg = Arc::clone(&connections);
        std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            connections_bg.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 4096];
            let _ = s1.read(&mut buf).unwrap();
            s1.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n11")
                .unwrap();
            let _ = s1.read(&mut buf);
            drop(s1);

            let (mut s2, _) = listener.accept().unwrap();
            connections_bg.fetch_add(1, Ordering::SeqCst);
            let _ = s2.read(&mut buf).unwrap();
            s2.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n22")
                .unwrap();
        });
        let get_client = KeepAlive::new(port);
        assert_eq!(
            get_client
                .request("GET", "/one", &[], None, Duration::from_secs(2))
                .unwrap()
                .body,
            b"11"
        );
        assert_eq!(
            get_client
                .request("GET", "/two", &[], None, Duration::from_secs(2))
                .unwrap()
                .body,
            b"22"
        );
        assert_eq!(connections.load(Ordering::SeqCst), 2);
    }
}
