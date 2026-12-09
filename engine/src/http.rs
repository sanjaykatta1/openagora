//! A small HTTP/1.1 client for apps on this computer. It only ever talks to
//! 127.0.0.1, so it needs no TLS, which keeps the engine one static binary.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};

const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;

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

/// Sends one request to `127.0.0.1:port` and reads the whole response.
pub fn request(
    method: &str,
    port: u16,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<Response> {
    request_with_limit(
        method,
        port,
        path,
        headers,
        body,
        timeout,
        MAX_RESPONSE_BYTES,
    )
}

fn request_with_limit(
    method: &str,
    port: u16,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout: Duration,
    max_bytes: usize,
) -> Result<Response> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .with_context(|| format!("connecting to 127.0.0.1:{port}"))?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    let mut head =
        format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    if let Some(body) = body {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    if let Some(body) = body {
        stream.write_all(body)?;
    }
    let deadline = Instant::now() + timeout;
    let mut raw = Vec::new();
    let mut header_end = None;
    let mut buf = [0u8; 8192];
    loop {
        let now = Instant::now();
        if now >= deadline {
            bail!("timed out reading HTTP response from 127.0.0.1:{port}");
        }
        let remaining = deadline.saturating_duration_since(now);
        stream.set_read_timeout(Some(remaining.max(Duration::from_millis(1))))?;
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if raw.len() + n > max_bytes {
                    bail!("HTTP response from 127.0.0.1:{port} exceeded {max_bytes} bytes");
                }
                let search_from = raw.len().saturating_sub(3);
                raw.extend_from_slice(&buf[..n]);
                if header_end.is_none() {
                    header_end = raw[search_from..]
                        .windows(4)
                        .position(|w| w == b"\r\n\r\n")
                        .map(|p| search_from + p);
                }
                if let Some(split) = header_end {
                    if response_complete(method, &raw, split, max_bytes)? {
                        break;
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                if Instant::now() >= deadline {
                    bail!("timed out reading HTTP response from 127.0.0.1:{port}");
                }
                continue;
            }
            Err(e) => return Err(e.into()),
        }
    }
    parse(&raw)
}

fn response_complete(method: &str, raw: &[u8], split: usize, max_bytes: usize) -> Result<bool> {
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .context("bad HTTP status line")?;
    if method.eq_ignore_ascii_case("HEAD")
        || status == 204
        || status == 304
        || (100..200).contains(&status)
    {
        return Ok(true);
    }
    let mut chunked = false;
    let mut content_length = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let k = k.trim();
            let v = v.trim();
            if k.eq_ignore_ascii_case("Transfer-Encoding") && is_chunked(v) {
                chunked = true;
            } else if k.eq_ignore_ascii_case("Content-Length") {
                if let Ok(len) = v.parse::<usize>() {
                    content_length = Some(len);
                }
            }
        }
    }
    let rest = &raw[split + 4..];
    if chunked {
        chunked_complete(rest, max_bytes)
    } else if let Some(length) = content_length {
        if length > max_bytes.saturating_sub(split + 4) {
            bail!("HTTP response exceeds {max_bytes} bytes");
        }
        Ok(rest.len() >= length)
    } else {
        Ok(false)
    }
}

fn is_chunked(value: &str) -> bool {
    value
        .split(',')
        .any(|part| part.trim().eq_ignore_ascii_case("chunked"))
}

fn parse_chunk_size(header: &[u8]) -> Result<usize> {
    let size_text = String::from_utf8_lossy(header);
    usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16)
        .context("bad chunk size")
}

fn chunked_complete(mut data: &[u8], max_bytes: usize) -> Result<bool> {
    loop {
        let Some(line_end) = data.windows(2).position(|w| w == b"\r\n") else {
            return Ok(false);
        };
        let size = parse_chunk_size(&data[..line_end])?;
        data = &data[line_end + 2..];
        if size == 0 {
            return Ok(data.starts_with(b"\r\n") || data.windows(4).any(|w| w == b"\r\n\r\n"));
        }
        if size > max_bytes {
            bail!("HTTP chunk size exceeds {max_bytes} bytes");
        }
        let Some(next) = size.checked_add(2) else {
            bail!("HTTP chunk size overflows");
        };
        if data.len() < next {
            return Ok(false);
        }
        data = &data[next..];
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
    response.body = if response.header("Transfer-Encoding").is_some_and(is_chunked) {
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

fn dechunk(mut data: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = data
            .windows(2)
            .position(|w| w == b"\r\n")
            .context("bad chunked body")?;
        let size = parse_chunk_size(&data[..line_end])?;
        data = &data[line_end + 2..];
        if size == 0 {
            return Ok(out);
        }
        if data.len() < size {
            bail!("truncated chunked body");
        }
        out.extend_from_slice(&data[..size]);
        data = size
            .checked_add(2)
            .and_then(|n| data.get(n..))
            .unwrap_or_default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn request_enforces_size_cap_deadline_and_early_framing() {
        use std::net::TcpListener;

        let serve = |handler: fn(TcpStream)| -> (u16, std::thread::JoinHandle<()>) {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let handle = std::thread::spawn(move || {
                if let Ok((stream, _)) = listener.accept() {
                    handler(stream);
                }
            });
            (port, handle)
        };

        // 1. Keep-alive Content-Length returns immediately without waiting for EOF.
        let (port1, h1) = serve(|mut s| {
            let mut req = [0u8; 256];
            let _ = s.read(&mut req);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi");
            std::thread::sleep(Duration::from_secs(2));
        });
        let started = Instant::now();
        let res = request("GET", port1, "/", &[], None, Duration::from_secs(2)).unwrap();
        assert_eq!(res.body, b"hi");
        assert!(started.elapsed() < Duration::from_secs(1));
        drop(h1);

        // 2. Keep-alive chunked returns as soon as 0\r\n\r\n arrives.
        let (port2, h2) = serve(|mut s| {
            let mut req = [0u8; 256];
            let _ = s.read(&mut req);
            let _ = s.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n",
            );
            std::thread::sleep(Duration::from_secs(2));
        });
        let started = Instant::now();
        let res = request("GET", port2, "/", &[], None, Duration::from_secs(2)).unwrap();
        assert_eq!(res.body, b"ok");
        assert!(started.elapsed() < Duration::from_secs(1));
        drop(h2);

        // 3. Trickle server hits overall deadline.
        let (port3, h3) = serve(|mut s| {
            let mut req = [0u8; 256];
            let _ = s.read(&mut req);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\n\r\n");
            for _ in 0..20 {
                if s.write_all(b"a").is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        });
        let err = request("GET", port3, "/", &[], None, Duration::from_millis(120)).unwrap_err();
        assert!(format!("{err:#}").contains("timed out"), "{err:#}");
        drop(h3);

        // 4. Size cap rejects streaming bodies over limit.
        let (port4, h4) = serve(|mut s| {
            let mut req = [0u8; 256];
            let _ = s.read(&mut req);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\n\r\n");
            let _ = s.write_all(&vec![b'x'; 1024]);
        });
        let err = request_with_limit("GET", port4, "/", &[], None, Duration::from_secs(1), 512)
            .unwrap_err();
        assert!(format!("{err:#}").contains("exceeded 512 bytes"), "{err:#}");
        drop(h4);

        // 5. Huge Content-Length header does not overflow usize addition.
        let (port5, h5) = serve(|mut s| {
            let mut req = [0u8; 256];
            let _ = s.read(&mut req);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 18446744073709551615\r\n\r\n");
        });
        let err = request("GET", port5, "/", &[], None, Duration::from_secs(1)).unwrap_err();
        assert!(format!("{err:#}").contains("exceeds"), "{err:#}");
        drop(h5);

        // 6. Huge chunk size header does not overflow size + 2.
        let (port6, h6) = serve(|mut s| {
            let mut req = [0u8; 256];
            let _ = s.read(&mut req);
            let _ = s.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\nffffffffffffffff\r\n",
            );
        });
        let err = request("GET", port6, "/", &[], None, Duration::from_secs(1)).unwrap_err();
        assert!(format!("{err:#}").contains("chunk size exceeds"), "{err:#}");
        drop(h6);

        // 7. Comma-separated Transfer-Encoding: gzip, chunked frames and dechunks cleanly.
        let (port7, h7) = serve(|mut s| {
            let mut req = [0u8; 256];
            let _ = s.read(&mut req);
            let _ = s.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n",
            );
            std::thread::sleep(Duration::from_secs(2));
        });
        let res = request("GET", port7, "/", &[], None, Duration::from_secs(2)).unwrap();
        assert_eq!(res.body, b"ok");
        drop(h7);
    }
}
