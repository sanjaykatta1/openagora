//! Installing, starting and stopping apps from their listings.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

use crate::catalog::Catalog;
use crate::github;
use crate::manifest::{Arch, Health, Manifest, McpAuth, Os, Port, Role, Shell};
use crate::paths::{self, Paths};
use crate::process;
use crate::state::{self, Installed, Running, StickyPort};
use crate::sunday;

/// How long a web app gets to start listening.
const START_TIMEOUT: Duration = Duration::from_secs(90);
/// How long a background app must stay up to count as started.
const SETTLE: Duration = Duration::from_secs(2);
const STOP_GRACE: Duration = Duration::from_secs(10);
/// How long to wait, once the app is up, for it to print its address.
const LOGGED_URL_TIMEOUT: Duration = Duration::from_secs(15);

pub struct Engine {
    pub paths: Paths,
    pub os: Os,
    pub arch: Option<Arch>,
}

#[derive(Debug)]
struct RunningElsewhere(String);
impl std::fmt::Display for RunningElsewhere {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} handed off to an existing instance outside OpenAgora",
            self.0
        )
    }
}
impl std::error::Error for RunningElsewhere {}

#[derive(Debug)]
pub enum Status {
    Running(Running),
    Stopped,
}

impl Engine {
    pub fn new() -> Result<Engine> {
        Self::with_paths(Paths::from_env()?)
    }

    pub fn with_paths(paths: Paths) -> Result<Engine> {
        Ok(Engine {
            paths,
            os: Os::current().context("this operating system is not supported")?,
            arch: Arch::current(),
        })
    }

    pub fn installed(&self, id: &str) -> Result<Option<Installed>> {
        state::read(&self.paths.state_file(id))
    }

    /// Whether what the listing provides is on this computer.
    pub fn present(&self, m: &Manifest) -> bool {
        let Some(provides) = m.install.provides.for_os(self.os) else {
            return false;
        };
        let provides = fill(provides, &vars(&[("app_dir", &self.paths.app_dir(&m.id))]));
        resolve(&provides).is_some()
    }

    pub fn install(&self, m: &Manifest) -> Result<Installed> {
        self.install_with_progress(m, None)
    }

    pub fn install_with_progress(
        &self,
        m: &Manifest,
        on_line: Option<&(dyn Fn(&str) + Send + Sync)>,
    ) -> Result<Installed> {
        if !m.platforms.contains(&self.os) {
            bail!("{} is not available on {}", m.name, self.os);
        }
        if self.installed(&m.id)?.is_some() {
            if self.present(m) {
                bail!("{} is already installed", m.name);
            }
            // Missing files can still belong to a running process. Stop it
            // before replacing its managed directory during repair.
            self.stop(m)?;
            // Removed outside OpenAgora since: the record is stale.
            state::remove(&self.paths.state_file(&m.id))?;
        }
        // The personal agent may already be on this computer. Never reinstall
        // it over the user's own setup; use it as it is.
        let was_present = self.present(m);
        if m.role == Role::Agent && was_present {
            return self.adopt(m);
        }
        let app_dir = self.paths.app_dir(&m.id);
        // Leftovers from an interrupted install would confuse the new one.
        if app_dir.exists() {
            fs::remove_dir_all(&app_dir)
                .with_context(|| format!("clearing {}", app_dir.display()))?;
        }
        fs::create_dir_all(&app_dir).with_context(|| format!("creating {}", app_dir.display()))?;
        let tmp = self.paths.tmp().join(&m.id);
        let result = self.run_install_steps(m, &app_dir, &tmp, on_line);
        let _ = fs::remove_dir_all(&tmp);
        match result {
            Ok(assets) => {
                let installed = Installed {
                    id: m.id.clone(),
                    installed_at: state::now(),
                    assets,
                    adopted: false,
                    clean: !was_present,
                };
                state::write(&self.paths.state_file(&m.id), &installed)?;
                Ok(installed)
            }
            Err(e) => {
                let _ = fs::remove_dir_all(&app_dir);
                Err(e.context(format!("installing {} failed; managed app files were cleaned up. The upstream installer may have left files outside OpenAgora", m.name)))
            }
        }
    }

    fn run_install_steps(
        &self,
        m: &Manifest,
        app_dir: &Path,
        tmp: &Path,
        on_line: Option<&(dyn Fn(&str) + Send + Sync)>,
    ) -> Result<Vec<String>> {
        let mut assets = Vec::new();
        for step in m.steps_for(self.os) {
            let mut vars = vars(&[("app_dir", app_dir)]);
            if let Some(download) = &step.download {
                let arch = self.arch.context("this CPU is not supported")?;
                let pattern = download
                    .asset
                    .for_arch(arch)
                    .with_context(|| format!("{} has no build for this CPU", m.name))?;
                let release = github::latest_release(&download.github)?;
                let asset = github::pick(&release, pattern)?;
                fs::create_dir_all(tmp)?;
                let dest = tmp.join(&asset.name);
                let msg = format!("downloading {} ({})", asset.name, release.tag);
                if let Some(cb) = on_line {
                    cb(&msg);
                } else {
                    println!("{msg}");
                }
                github::download(asset, &dest)?;
                assets.push(format!("{}@{}", asset.name, release.tag));
                vars.insert("download", dest.display().to_string());
            }
            let script = fill(&step.run, &vars);
            run_shell_with(
                step.shell,
                &script,
                app_dir,
                vars.get("download").map(String::as_str),
                on_line,
            )?;
        }
        let provides = m
            .install
            .provides
            .for_os(self.os)
            .context("listing has no provides for this OS")?;
        let provides = fill(provides, &vars(&[("app_dir", app_dir)]));
        if resolve(&provides).is_none() {
            bail!("the install finished but {provides} was not found");
        }
        Ok(assets)
    }

    /// Records an app that is already on this computer, without running its
    /// installer.
    pub fn adopt(&self, m: &Manifest) -> Result<Installed> {
        if !m.platforms.contains(&self.os) {
            bail!("{} is not available on {}", m.name, self.os);
        }
        if let Some(installed) = self.installed(&m.id)? {
            return Ok(installed);
        }
        if !self.present(m) {
            bail!(
                "{} is not on this computer. Install it with: openagora install {}",
                m.name,
                m.id
            );
        }
        let installed = Installed {
            id: m.id.clone(),
            installed_at: state::now(),
            assets: Vec::new(),
            adopted: true,
            clean: false,
        };
        state::write(&self.paths.state_file(&m.id), &installed)?;
        Ok(installed)
    }

    /// Runs the app's own update command.
    pub fn update(&self, m: &Manifest) -> Result<()> {
        self.update_with_progress(m, None)
    }

    pub fn update_with_progress(
        &self,
        m: &Manifest,
        on_line: Option<&(dyn Fn(&str) + Send + Sync)>,
    ) -> Result<()> {
        if self.installed(&m.id)?.is_none() {
            bail!("{} is not installed", m.name);
        }
        let Some(cmd) = &m.update else {
            bail!("{} has no update command", m.name);
        };
        let app_dir = self.paths.app_dir(&m.id);
        fs::create_dir_all(&app_dir).with_context(|| format!("creating {}", app_dir.display()))?;
        run_shell_with(
            self.shell(),
            &fill(&cmd.run, &vars(&[("app_dir", &app_dir)])),
            &app_dir,
            None,
            on_line,
        )?;
        if m.role == Role::Agent {
            sunday::refresh_version(self, m)?;
        }
        Ok(())
    }

    /// Stops and removes an app. An app OpenAgora adopted rather than
    /// installed is only forgotten: its own uninstaller is not run. Removing
    /// the personal agent deletes its OpenAgora profile and nothing else.
    /// Returns a note for the user when something was deliberately kept.
    pub fn uninstall(&self, m: &Manifest) -> Result<Option<String>> {
        self.uninstall_with_progress(m, None)
    }

    pub fn uninstall_with_progress(
        &self,
        m: &Manifest,
        on_line: Option<&(dyn Fn(&str) + Send + Sync)>,
    ) -> Result<Option<String>> {
        let Some(installed) = self.installed(&m.id)? else {
            bail!("{} is not installed", m.name);
        };
        if let Status::Running(_) = self.status(&m.id)? {
            self.stop(m)?;
        }
        let app_dir = self.paths.app_dir(&m.id);
        let mut note = None;
        if m.role == Role::Agent {
            note = sunday::remove_profile(self, m)?;
        } else if installed.adopted {
            note = Some(format!(
                "OpenAgora didn't install {}, so it stays on this computer.",
                m.name
            ));
        } else if let Some(cmd) = &m.uninstall {
            run_shell_with(
                self.shell(),
                &fill(&cmd.run, &vars(&[("app_dir", &app_dir)])),
                &app_dir,
                None,
                on_line,
            )?;
        }
        if app_dir.exists() {
            fs::remove_dir_all(&app_dir)
                .with_context(|| format!("removing {}", app_dir.display()))?;
        }
        state::remove(&self.paths.state_file(&m.id))?;
        state::remove(&self.paths.run_file(&m.id))?;
        Ok(note)
    }

    fn shell(&self) -> Shell {
        if self.os == Os::Windows {
            Shell::Powershell
        } else {
            Shell::Sh
        }
    }

    /// Running only if the recorded process is still alive; clears stale records.
    pub fn status(&self, id: &str) -> Result<Status> {
        let run_file = self.paths.run_file(id);
        match state::read::<Running>(&run_file)? {
            Some(running) if process::alive(running.pid) => Ok(Status::Running(running)),
            Some(_) => {
                state::remove(&run_file)?;
                Ok(Status::Stopped)
            }
            None => Ok(Status::Stopped),
        }
    }

    pub fn start(&self, m: &Manifest) -> Result<Running> {
        if self.installed(&m.id)?.is_none() {
            bail!("{} is not installed (openagora install {})", m.name, m.id);
        }
        if let Status::Running(running) = self.status(&m.id)? {
            if running.profile == m.profile {
                return Ok(running);
            }
            // Started by an earlier OpenAgora outside the agent's own profile.
            self.stop(m)?;
        }
        if m.role == Role::Agent {
            sunday::prepare_start(self, m)?;
        }
        let app_dir = self.paths.app_dir(&m.id);
        // Tools that put their commands in the app's folder expect it to exist.
        fs::create_dir_all(&app_dir).with_context(|| format!("creating {}", app_dir.display()))?;
        let port = match &m.run.port {
            Some(Port::Fixed(port)) => Some(*port),
            Some(Port::Named(_)) if m.agent.is_some() => Some(self.sticky_port(&m.id)?),
            Some(Port::Named(_)) => Some(process::free_port()?),
            None => None,
        };
        let mut vars = vars(&[("app_dir", &app_dir)]);
        if let Some(port) = port {
            vars.insert("port", port.to_string());
        }
        if let Some(profile) = &m.profile {
            vars.insert("profile", profile.clone());
        }
        let command = m
            .run
            .command
            .for_os(self.os)
            .context("listing has no run command for this OS")?;
        let command = fill(command, &vars);
        let program = resolve(&command).with_context(|| format!("{command} was not found"))?;
        let args: Vec<String> = m.run.args.iter().map(|a| fill(a, &vars)).collect();
        let log = self.paths.log_file(&m.id);
        // Only output from this start counts when looking for the app's address.
        let log_start = fs::metadata(&log).map(|meta| meta.len()).unwrap_or(0);
        let mut child = process::spawn(&program, &args, &app_dir, &log)?;
        let pid = child.id();
        let mut running = Running {
            pid,
            port,
            url: m.ui.url.as_ref().map(|u| fill(u, &vars)),
            started_at: state::now(),
            profile: m.profile.clone(),
        };
        state::write(&self.paths.run_file(&m.id), &running)?;

        let ready = match (&m.run.health, port) {
            (Health { tcp: true, .. }, Some(port)) => {
                process::wait_healthy(&mut child, START_TIMEOUT, || process::port_open(port))
            }
            _ => {
                std::thread::sleep(SETTLE);
                match child.try_wait()? {
                    None => Ok(()),
                    Some(exit) if exit.success() && m.ui.show_args.is_some() => {
                        state::remove(&self.paths.run_file(&m.id))?;
                        return Err(RunningElsewhere(m.name.clone()).into());
                    }
                    Some(exit) => Err(anyhow::anyhow!(
                        "the app exited right after starting ({exit})"
                    )),
                }
            }
        };
        if let Err(e) = ready {
            let _ = process::stop(pid, STOP_GRACE);
            let _ = child.wait();
            state::remove(&self.paths.run_file(&m.id))?;
            let tail = tail(&log, 15).unwrap_or_default();
            bail!(
                "{} did not start: {e}\nlast lines of {}:\n{tail}",
                m.name,
                log.display()
            );
        }
        process::reap(child);
        if let Some(marker) = &m.ui.url_from_log_after {
            match wait_for_logged_url(&log, log_start, marker, LOGGED_URL_TIMEOUT) {
                Some(url) => {
                    running.url = Some(url);
                    state::write(&self.paths.run_file(&m.id), &running)?;
                }
                None => eprintln!(
                    "warning: {} did not print its address after {marker:?}; using the default address",
                    m.name
                ),
            }
        }
        Ok(running)
    }

    /// Open a native app's own window without restarting its managed instance.
    pub fn show(&self, m: &Manifest) -> Result<Option<Running>> {
        let args =
            m.ui.show_args
                .as_ref()
                .with_context(|| format!("{} has no native window action", m.name))?;
        let running = match self.status(&m.id)? {
            Status::Stopped => match self.start(m) {
                Ok(r) => r,
                // The relaunch already raised an instance started outside OpenAgora.
                Err(e) if e.is::<RunningElsewhere>() => return Ok(None),
                Err(e) => return Err(e),
            },
            Status::Running(r) => r,
        };
        let app_dir = self.paths.app_dir(&m.id);
        let vars = vars(&[("app_dir", &app_dir)]);
        let command = fill(
            m.run.command.for_os(self.os).context("no run command")?,
            &vars,
        );
        let program = resolve(&command)
            .with_context(|| format!("{command} was not found; reinstall {}", m.name))?;
        let args: Vec<_> = args.iter().map(|a| fill(a, &vars)).collect();
        let log = self.paths.log_file(&m.id);
        let mut child = process::spawn(&program, &args, &app_dir, &log)?;
        let deadline = std::time::Instant::now() + STOP_GRACE;
        loop {
            if let Some(exit) = child.try_wait()? {
                if !exit.success() {
                    bail!(
                        "{} could not show its window ({exit}); see {}",
                        m.name,
                        log.display()
                    );
                }
                return Ok(Some(running));
            }
            if std::time::Instant::now() >= deadline {
                let _ = process::stop(child.id(), STOP_GRACE);
                let _ = child.wait();
                bail!(
                    "{} did not acknowledge opening its window; see {}",
                    m.name,
                    log.display()
                );
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// The port an app with an MCP server keeps: the engine's OAuth grant
    /// names the server's address, so it stays the same from start to start.
    /// Only when something else holds it does the app get a new one (and the
    /// grant is checked again on its next use).
    fn sticky_port(&self, id: &str) -> Result<u16> {
        let file = self.paths.port_file(id);
        if let Some(StickyPort { port }) = state::read::<StickyPort>(&file)? {
            if !process::port_open(port) {
                return Ok(port);
            }
        }
        let port = process::free_port()?;
        state::write(&file, &StickyPort { port })?;
        Ok(port)
    }

    pub fn stop(&self, m: &Manifest) -> Result<bool> {
        match self.status(&m.id)? {
            Status::Running(running) => {
                process::stop(running.pid, STOP_GRACE)?;
                state::remove(&self.paths.run_file(&m.id))?;
                Ok(true)
            }
            Status::Stopped => Ok(false),
        }
    }
}

fn vars(pairs: &[(&'static str, &Path)]) -> BTreeMap<&'static str, String> {
    pairs
        .iter()
        .map(|(k, v)| (*k, v.display().to_string()))
        .collect()
}

/// Replaces `{name}` placeholders. Validation already rejected unknown names.
pub fn fill(text: &str, vars: &BTreeMap<&'static str, String>) -> String {
    vars.iter().fold(text.to_string(), |acc, (k, v)| {
        acc.replace(&format!("{{{k}}}"), v)
    })
}

fn pump_lines(pipe: Option<impl std::io::Read + Send>, on_line: &(dyn Fn(&str) + Send + Sync)) {
    let Some(pipe) = pipe else { return };
    for line in BufReader::new(pipe).lines().map_while(Result::ok) {
        on_line(&line);
    }
}

fn run_shell_with(
    shell: Shell,
    script: &str,
    cwd: &Path,
    download: Option<&str>,
    on_line: Option<&(dyn Fn(&str) + Send + Sync)>,
) -> Result<()> {
    let mut cmd = match shell {
        Shell::Sh => {
            let mut c = Command::new("sh");
            c.args(["-c", script]);
            c
        }
        Shell::Powershell => {
            let mut c = Command::new("powershell");
            c.args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                script,
            ]);
            c
        }
    };
    cmd.env_remove("OPENAGORA_DOWNLOAD");
    if let Some(download) = download {
        cmd.env("OPENAGORA_DOWNLOAD", download);
    }
    cmd.current_dir(cwd)
        .env("OPENAGORA_APP_DIR", cwd)
        .env("PATH", search_path());

    let status = if let Some(cb) = on_line {
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().with_context(|| format!("running {script}"))?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        std::thread::scope(|scope| {
            let out_h = scope.spawn(|| pump_lines(stdout, cb));
            let err_h = scope.spawn(|| pump_lines(stderr, cb));
            let status = child.wait().with_context(|| format!("running {script}"))?;
            let _ = out_h.join();
            let _ = err_h.join();
            Ok::<_, anyhow::Error>(status)
        })?
    } else {
        cmd.status().with_context(|| format!("running {script}"))?
    };
    if !status.success() {
        bail!("command failed ({status}): {script}");
    }
    Ok(())
}

pub fn listing_json(engine: &Engine, m: &Manifest) -> Result<Value> {
    let os = engine.os;
    let available = m.platforms.contains(&os);
    let steps: Vec<Value> = m
        .steps_for(os)
        .map(|step| {
            let download = step.download.as_ref().map(|d| {
                json!({
                    "github": d.github,
                    "asset": engine.arch.and_then(|a| d.asset.for_arch(a)),
                })
            });
            json!({ "download": download, "run": step.run })
        })
        .collect();
    let permissions: Vec<Value> = m
        .agent
        .iter()
        .flat_map(|a| &a.permissions)
        .map(|p| {
            json!({
                "id": p.id,
                "description": p.description,
                "default": format!("{:?}", p.default).to_lowercase(),
            })
        })
        .collect();
    let destination = m.destination.as_ref().map(|d| {
        json!({"accepts": d.accepts, "deliver": d.deliver.as_str(), "adapter": d.adapter, "folder": d.folder, "url": d.url})
    });
    let mcp_auth = m.agent.as_ref().map(|a| match a.mcp.auth {
        McpAuth::Oauth => "oauth",
        McpAuth::None => "none",
    });
    let record = engine.installed(&m.id)?;
    let installed = record.is_some();
    let (status, pid, url, port) = match engine.status(&m.id)? {
        Status::Running(r) => ("running", Some(r.pid), r.url, r.port),
        Status::Stopped if installed => ("stopped", None, None, None),
        Status::Stopped => ("not-installed", None, None, None),
    };
    // The app's plain address. `url` can differ: a one-time sign-in link the
    // app printed at startup, which only works for the first visit.
    let home_url = match (&m.ui.url, port) {
        (Some(template), Some(port)) => Some(template.replace("{port}", &port.to_string())),
        _ => None,
    };
    Ok(json!({
        "id": m.id,
        "name": m.name,
        "summary": m.summary,
        "category": m.category,
        "homepage": m.homepage,
        "source": m.source,
        "license": m.license,
        "platforms": m.platforms.iter().map(|o| o.to_string()).collect::<Vec<_>>(),
        "available": available,
        "role": format!("{:?}", m.role).to_lowercase(),
        "profile": m.profile,
        "ui": format!("{:?}", m.ui.kind).to_lowercase(),
        "steps": steps,
        "setup_notes": m.install.notes.as_ref().and_then(|notes| notes.for_os(os)),
        "permissions": permissions,
        "destination": destination,
        "mcp_auth": mcp_auth,
        "installed": installed,
        "adopted": record.as_ref().is_some_and(|i| i.adopted),
        "present": engine.present(m),
        "can_open_window": m.ui.show_args.is_some(),
        "status": status,
        "pid": pid,
        "url": url,
        "home_url": home_url,
    }))
}

pub fn catalog_json(engine: &Engine, catalog: &Catalog, query: Option<&str>) -> Result<Vec<Value>> {
    let listings = match query {
        Some(q) => catalog.search(q),
        None => catalog.listings.values().collect(),
    };
    listings
        .iter()
        .map(|l| listing_json(engine, &l.manifest))
        .collect()
}

/// PATH plus ~/.local/bin: official installers often put commands there
/// before it is on the user's PATH.
fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|p| env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Ok(home) = paths::home() {
        let local = home.join(".local/bin");
        if !dirs.contains(&local) {
            dirs.push(local);
        }
    }
    dirs
}

/// The PATH apps' own commands (install, update, uninstall) run with.
pub fn search_path() -> std::ffi::OsString {
    env::join_paths(search_dirs()).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

/// A path that exists, or a command name found on PATH or in ~/.local/bin.
pub fn resolve(target: &str) -> Option<PathBuf> {
    let path = Path::new(target);
    if path.components().count() > 1 || path.is_absolute() {
        return path.exists().then(|| path.to_path_buf());
    }
    let dirs = search_dirs();
    let exts: Vec<String> = if cfg!(windows) {
        env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT".into())
            .split(';')
            .map(str::to_lowercase)
            .chain([String::new()])
            .collect()
    } else {
        vec![String::new()]
    };
    dirs.iter()
        .flat_map(|d| exts.iter().map(move |e| d.join(format!("{target}{e}"))))
        .find(|p| p.is_file())
}

/// Finds the first local address printed after `marker` in the log, reading
/// only what was written since `from`. Anything not on 127.0.0.1/localhost is
/// ignored, so an app can't point its tab at another site.
fn wait_for_logged_url(log: &Path, from: u64, marker: &str, timeout: Duration) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};

    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Ok(mut file) = fs::File::open(log)
            && let Ok(meta) = file.metadata()
            && meta.len() > from
            && file.seek(SeekFrom::Start(from)).is_ok()
        {
            let mut bytes = Vec::with_capacity((meta.len() - from) as usize);
            if file.read_to_end(&mut bytes).is_ok() {
                let text = String::from_utf8_lossy(&bytes);
                if let Some(url) = logged_url(&text, marker) {
                    return Some(url);
                }
            }
        }
        if std::time::Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

pub fn logged_url(text: &str, marker: &str) -> Option<String> {
    text.match_indices(marker).find_map(|(i, _)| {
        let url = text[i + marker.len()..].split_whitespace().next()?;
        ["http://127.0.0.1:", "http://localhost:"]
            .iter()
            .any(|prefix| url.starts_with(prefix))
            .then(|| url.to_string())
    })
}

pub fn tail(path: &Path, lines: usize) -> Result<String> {
    use std::io::{Read, Seek, SeekFrom};

    const CHUNK: usize = 8192;
    let mut file = fs::File::open(path).with_context(|| format!("reading {}", path.display()))?;
    let mut pos = file.metadata()?.len();
    if lines == 0 || pos == 0 {
        return Ok(String::new());
    }

    let mut out_reversed: Vec<String> = Vec::with_capacity(lines.min(1024));
    let mut carry: Vec<u8> = Vec::new();
    let mut at_eof = true;

    while pos > 0 && out_reversed.len() < lines {
        let read_len = (pos as usize).min(CHUNK);
        pos -= read_len as u64;
        file.seek(SeekFrom::Start(pos))?;
        let mut buf = vec![0u8; read_len];
        file.read_exact(&mut buf)?;
        buf.extend_from_slice(&carry);

        if at_eof {
            at_eof = false;
            if buf.ends_with(b"\n") {
                buf.pop();
                if buf.ends_with(b"\r") {
                    buf.pop();
                }
            }
        }

        let mut end = buf.len();
        while out_reversed.len() < lines {
            let Some(nl) = buf[..end].iter().rposition(|&b| b == b'\n') else {
                break;
            };
            let slice = buf[nl + 1..end]
                .strip_suffix(b"\r")
                .unwrap_or(&buf[nl + 1..end]);
            out_reversed.push(String::from_utf8_lossy(slice).into_owned());
            end = nl;
        }
        carry = buf[..end].to_vec();
    }

    if out_reversed.len() < lines && !(at_eof && carry.is_empty()) && pos == 0 {
        let slice = carry.strip_suffix(b"\r").unwrap_or(&carry);
        out_reversed.push(String::from_utf8_lossy(slice).into_owned());
    }

    out_reversed.reverse();
    Ok(out_reversed.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::{logged_url, tail};

    #[test]
    fn finds_local_urls_after_the_marker_only() {
        let log = "starting\nPairing URL: http://127.0.0.1:4000/pair#token=x\nready";
        assert_eq!(
            logged_url(log, "Pairing URL: ").as_deref(),
            Some("http://127.0.0.1:4000/pair#token=x")
        );
        assert_eq!(
            logged_url("Pairing URL: https://evil.example/", "Pairing URL: "),
            None
        );
        assert_eq!(logged_url("nothing here", "Pairing URL: "), None);
        // A later local URL is used if an earlier one isn't local.
        let mixed = "Pairing URL: https://x.example/ then Pairing URL: http://localhost:9/a";
        assert_eq!(
            logged_url(mixed, "Pairing URL: ").as_deref(),
            Some("http://localhost:9/a")
        );
    }

    #[test]
    fn tail_matches_last_lines_across_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("app.log");
        let many: String = (0..1200)
            .map(|i| format!("line-{i:04}-padding-0123456789abcdef\r\n"))
            .collect();
        std::fs::write(&file, &many).unwrap();
        assert_eq!(
            tail(&file, 3).unwrap(),
            "line-1197-padding-0123456789abcdef\nline-1198-padding-0123456789abcdef\nline-1199-padding-0123456789abcdef"
        );
        assert_eq!(tail(&file, 0).unwrap(), "");

        let blank_end = dir.path().join("blank.log");
        std::fs::write(&blank_end, "a\n\n").unwrap();
        assert_eq!(tail(&blank_end, 2).unwrap(), "a\n");

        let empty = dir.path().join("empty.log");
        std::fs::write(&empty, "").unwrap();
        assert_eq!(tail(&empty, 10).unwrap(), "");
    }
}
