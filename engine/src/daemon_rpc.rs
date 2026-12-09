//! JSON-RPC handlers for the desktop window over `openagora serve`, so the UI
//! never spawns CLI subprocesses for normal queries or actions.

use std::fs;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::time::{Duration, Instant, UNIX_EPOCH};

use anyhow::Result;
use serde_json::{Value, json};

use crate::agents;
use crate::apps::{self, Engine};
use crate::audit;
use crate::broker;
use crate::connections;
use crate::gateway::Gateway;
use crate::history;
use crate::manifest::{Role, valid_id};
use crate::memory;
use crate::paths;
use crate::process;
use crate::state::{self, Running};
use crate::sunday::{self, Start};

pub const CAPABILITIES: &[&str] = &[
    "catalog/list",
    "sunday/status",
    "sunday/setup",
    "sunday/connect",
    "sunday/disconnect",
    "settings/snapshot",
    "audit/list",
    "app/install",
    "app/uninstall",
    "app/start",
    "app/stop",
    "app/update",
    "app/open",
    "app/logs",
    "agents/list",
    "agents/setup",
    "agents/remove",
    "connections/disconnect",
    "memory/status",
    "memory/use",
    "memory/off",
    "memory/digest",
    "sessions/revoke",
    "broker/state",
    "broker/revoke",
    "broker/never/add",
    "broker/never/remove",
    "background/status",
    "background/turn",
    "background/pause",
    "background/resume",
    "background/clear",
    "background/keep",
];

fn engine_ok(stdout: impl Into<String>) -> Value {
    json!({
        "ok": true,
        "stdout": stdout.into(),
        "stderr": "",
        "status": 0,
    })
}

fn engine_err(err: anyhow::Error) -> Value {
    json!({
        "ok": false,
        "stdout": "",
        "stderr": format!("{err:#}"),
        "status": 1,
    })
}

fn from_result(res: Result<String>) -> Value {
    match res {
        Ok(out) => engine_ok(out),
        Err(err) => engine_err(err),
    }
}

fn require_id<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    let id = params[key]
        .as_str()
        .ok_or_else(|| format!("missing {key}"))?;
    if !valid_id(id) {
        return Err(format!("invalid {key} {id:?}"));
    }
    Ok(id)
}

fn require_nonempty_arg<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    let val = params[key]
        .as_str()
        .ok_or_else(|| format!("missing {key}"))?;
    if val.is_empty() || val.contains('\0') {
        return Err(format!("invalid {key}"));
    }
    Ok(val)
}

fn broker_state_json(paths: &crate::paths::Paths) -> Result<Value> {
    let grants = broker::grants(paths)?;
    let built_in = broker::built_in_rules();
    let user = broker::user_rules(paths)?;
    Ok(json!({
        "grants": grants,
        "never": {
            "built_in": built_in,
            "user": user,
        }
    }))
}

fn coding_agents_json(paths: &crate::paths::Paths) -> Result<Value> {
    let (agents_res, conns_res) = std::thread::scope(|scope| {
        let a = scope.spawn(|| agents::list_json(paths));
        let c = scope.spawn(|| connections::list_json(paths));
        (
            a.join()
                .unwrap_or_else(|_| Err(anyhow::anyhow!("listing coding agents failed"))),
            c.join()
                .unwrap_or_else(|_| Err(anyhow::anyhow!("listing connections failed"))),
        )
    });
    Ok(json!({
        "agents": agents_res?,
        "connections": conns_res?,
    }))
}

fn record_user_audit(
    gateway: &Gateway,
    action: &str,
    target: &str,
    decision: Option<&str>,
    outcome: impl Into<String>,
) {
    let mut entry = audit::Entry::new("user", action, target);
    if let Some(decision) = decision {
        entry.decision = decision.into();
    }
    entry.via = Some("OpenAgora desktop".into());
    entry.outcome = outcome.into();
    gateway.audit(&entry);
}

impl Gateway {
    pub(crate) fn push_desktop(&self, method: &str, params: Value) {
        if !self.desktop_supports_push() {
            return;
        }
        if let Some(desktop) = self.desktop() {
            let _ = desktop.notify(method, params);
        }
    }

    pub(crate) fn push_app_changed(&self, id: &str, is_agent: bool) {
        self.push_desktop("catalog/changed", json!({ "id": id }));
        if is_agent {
            self.push_desktop("sunday/changed", json!({ "id": id }));
        }
    }

    pub(crate) fn handle_rpc(&self, method: &str, params: &Value) -> Option<Result<Value, String>> {
        Some(match method {
            "catalog/list" => self.rpc_catalog_list(params),
            "sunday/status" => self.rpc_sunday_status(),
            "sunday/setup" => self.rpc_sunday_setup(params),
            "sunday/connect" => self.rpc_sunday_connect(),
            "sunday/disconnect" => self.rpc_sunday_disconnect(),
            "settings/snapshot" => self.rpc_settings_snapshot(),
            "audit/list" => self.rpc_audit_list(params),
            "app/install" => self.rpc_app_install(params),
            "app/uninstall" => self.rpc_app_uninstall(params),
            "app/start" => self.rpc_app_start(params),
            "app/stop" => self.rpc_app_stop(params),
            "app/update" => self.rpc_app_update(params),
            "app/open" => self.rpc_app_open(params),
            "app/logs" => self.rpc_app_logs(params),
            "agents/list" => coding_agents_json(&self.paths).map_err(|e| format!("{e:#}")),
            "agents/setup" => self.rpc_agent_setup(params),
            "agents/remove" => self.rpc_agent_remove(params),
            "connections/disconnect" => self.rpc_connection_disconnect(params),
            "memory/status" => self.rpc_memory_status(),
            "memory/use" => self.rpc_memory_use(params),
            "memory/off" => self.rpc_memory_off(),
            "memory/digest" => self.rpc_memory_digest(params),
            "sessions/revoke" => self.rpc_sessions_revoke(params),
            "broker/state" => broker_state_json(&self.paths).map_err(|e| format!("{e:#}")),
            "broker/revoke" => self.rpc_broker_revoke(params),
            "broker/never/add" => self.rpc_never_add(params),
            "broker/never/remove" => self.rpc_never_remove(params),
            "background/status" => self.rpc_background_status(),
            "background/turn" => self.rpc_background_turn(params),
            "background/pause" => self.rpc_background_pause(params),
            "background/resume" => self.rpc_background_resume(),
            "background/clear" => self.rpc_background_clear(),
            "background/keep" => self.rpc_background_keep(params),
            _ => return None,
        })
    }

    fn rpc_engine(&self) -> Result<Engine, String> {
        Engine::with_paths(self.paths.clone()).map_err(|e| format!("{e:#}"))
    }

    fn rpc_catalog_list(&self, params: &Value) -> Result<Value, String> {
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let engine = self.rpc_engine()?;
        let query = params["query"].as_str();
        let items = apps::catalog_json(&engine, &catalog, query).map_err(|e| format!("{e:#}"))?;
        Ok(Value::Array(items))
    }

    fn rpc_sunday_status(&self) -> Result<Value, String> {
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .agent()
            .ok_or_else(|| "this catalog has no personal agent".to_string())?;
        let engine = self.rpc_engine()?;
        sunday::status_json(&engine, m).map_err(|e| format!("{e:#}"))
    }

    fn rpc_sunday_setup(&self, params: &Value) -> Result<Value, String> {
        let choice = params["choice"].as_str().unwrap_or("default");
        let (start, use_existing) = match choice {
            "default" => (None, false),
            "fresh" => (Some(Start::Fresh), false),
            "clone" => (Some(Start::Clone { channels: false }), false),
            "clone-channels" => (Some(Start::Clone { channels: true }), false),
            "existing" => (None, true),
            other => return Err(format!("invalid setup choice {other:?}")),
        };
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .agent()
            .ok_or_else(|| "this catalog has no personal agent".to_string())?;
        let engine = self.rpc_engine()?;
        let res = sunday::setup(&engine, m, start, use_existing).map(|profile| {
            format!(
                "Sunday is set up in {}'s {:?} profile ({}). Start it with: openagora start {}",
                m.name, profile.profile, profile.dir, m.id
            )
        });
        if res.is_ok() {
            self.push_desktop("sunday/changed", json!({ "id": m.id }));
        }
        Ok(from_result(res))
    }

    fn rpc_sunday_connect(&self) -> Result<Value, String> {
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .agent()
            .ok_or_else(|| "this catalog has no personal agent".to_string())?;
        let engine = self.rpc_engine()?;
        let res = sunday::connect(&engine, m).map(|others| {
            let mut msg = "Sunday now uses OpenAgora. Start a new Sunday session to pick it up.".to_string();
            if !others.is_empty() {
                msg.push_str(&format!(
                    "\nSunday's profile also has MCP servers from your earlier setup: {}. They don't go through OpenAgora, so OpenAgora can't check what Sunday does with them. Remove them on Hermes's MCP page if OpenAgora's should be Sunday's only one.",
                    others.join(", ")
                ));
            }
            msg
        });
        if res.is_ok() {
            self.push_desktop("sunday/changed", json!({ "id": m.id }));
        }
        Ok(from_result(res))
    }

    fn rpc_sunday_disconnect(&self) -> Result<Value, String> {
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .agent()
            .ok_or_else(|| "this catalog has no personal agent".to_string())?;
        let engine = self.rpc_engine()?;
        let res =
            sunday::disconnect(&engine, m).map(|()| "Sunday no longer uses OpenAgora.".to_string());
        if res.is_ok() {
            self.push_desktop("sunday/changed", json!({ "id": m.id }));
        }
        Ok(from_result(res))
    }

    fn rpc_settings_snapshot(&self) -> Result<Value, String> {
        let paths = &self.paths;
        let (broker_res, background_res, audit_res) = std::thread::scope(|scope| {
            let h_broker = scope.spawn(|| broker_state_json(paths));
            let h_background = scope.spawn(|| {
                let settings = history::settings(paths);
                history::prune(paths, state::now(), settings.keep_days)?;
                history::status(paths)
            });
            let h_audit = scope.spawn(|| audit::read(paths, 1000));
            (
                h_broker
                    .join()
                    .unwrap_or_else(|_| Err(anyhow::anyhow!("broker status failed"))),
                h_background
                    .join()
                    .unwrap_or_else(|_| Err(anyhow::anyhow!("background status failed"))),
                h_audit
                    .join()
                    .unwrap_or_else(|_| Err(anyhow::anyhow!("audit read failed"))),
            )
        });

        Ok(json!({
            "broker": broker_res.map_err(|e| format!("{e:#}"))?,
            "background": background_res.map_err(|e| format!("{e:#}"))?,
            "audit": audit_res.map_err(|e| format!("{e:#}"))?,
        }))
    }

    fn rpc_audit_list(&self, params: &Value) -> Result<Value, String> {
        let limit = params["limit"]
            .as_u64()
            .map(|n| n.clamp(1, 5000) as usize)
            .unwrap_or(1000);
        let entries = audit::read(&self.paths, limit).map_err(|e| format!("{e:#}"))?;
        serde_json::to_value(entries).map_err(|e| format!("{e:#}"))
    }

    fn rpc_acquire_busy<'a>(&'a self, id: &str, name: &str) -> Result<RpcBusyGuard<'a>, Value> {
        if !self.busy.lock().unwrap().insert(id.to_string()) {
            return Err(engine_err(anyhow::anyhow!(
                "{name} is already being installed, updated or removed. Wait for that to finish."
            )));
        }
        Ok(RpcBusyGuard {
            gateway: self,
            id: id.to_string(),
        })
    }

    fn rpc_app_install(&self, params: &Value) -> Result<Value, String> {
        let id = require_id(params, "id")?;
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .listings
            .get(id)
            .map(|l| &l.manifest)
            .ok_or_else(|| format!("unknown app {id:?}"))?;
        let _busy = match self.rpc_acquire_busy(&m.id, &m.name) {
            Ok(g) => g,
            Err(err_val) => return Ok(err_val),
        };
        let engine = self.rpc_engine()?;
        let app_id = m.id.clone();
        let on_line = |line: &str| {
            self.push_desktop("app/progress", json!({ "id": &app_id, "line": line }));
        };
        let res = engine.install_with_progress(m, Some(&on_line)).map(|_| {
            format!(
                "Installed {}. Start it with: openagora start {}",
                m.name, m.id
            )
        });
        if res.is_ok() {
            self.push_app_changed(&m.id, m.role == Role::Agent);
        }
        Ok(from_result(res))
    }

    fn rpc_app_update(&self, params: &Value) -> Result<Value, String> {
        let id = require_id(params, "id")?;
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .listings
            .get(id)
            .map(|l| &l.manifest)
            .ok_or_else(|| format!("unknown app {id:?}"))?;
        if m.update.is_none() {
            return Ok(engine_err(anyhow::anyhow!(
                "{} has no update command",
                m.name
            )));
        }
        let _busy = match self.rpc_acquire_busy(&m.id, &m.name) {
            Ok(g) => g,
            Err(err_val) => return Ok(err_val),
        };
        let engine = self.rpc_engine()?;
        let app_id = m.id.clone();
        let on_line = |line: &str| {
            self.push_desktop("app/progress", json!({ "id": &app_id, "line": line }));
        };
        let res = engine
            .update_with_progress(m, Some(&on_line))
            .map(|()| format!("Updated {}.", m.name));
        if res.is_ok() {
            self.push_app_changed(&m.id, m.role == Role::Agent);
        }
        Ok(from_result(res))
    }

    fn rpc_app_uninstall(&self, params: &Value) -> Result<Value, String> {
        let id = require_id(params, "id")?;
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .listings
            .get(id)
            .map(|l| &l.manifest)
            .ok_or_else(|| format!("unknown app {id:?}"))?;
        let _busy = match self.rpc_acquire_busy(&m.id, &m.name) {
            Ok(g) => g,
            Err(err_val) => return Ok(err_val),
        };
        let engine = self.rpc_engine()?;
        let noop = |_line: &str| {};
        let res = engine.uninstall_with_progress(m, Some(&noop)).map(|note| {
            let mut out = if m.role == Role::Agent {
                format!("Removed Sunday. {} is still installed.", m.name)
            } else {
                format!("Removed {}.", m.name)
            };
            if let Some(note) = note {
                out.push('\n');
                out.push_str(&note);
            }
            out
        });
        self.drop_t3_client(&m.id);
        if res.is_ok() {
            self.push_app_changed(&m.id, m.role == Role::Agent);
        }
        Ok(from_result(res))
    }

    fn rpc_app_start(&self, params: &Value) -> Result<Value, String> {
        let id = require_id(params, "id")?;
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .listings
            .get(id)
            .map(|l| &l.manifest)
            .ok_or_else(|| format!("unknown app {id:?}"))?;
        let engine = self.rpc_engine()?;
        let res = engine.start(m).map(|running| match running.url {
            Some(url) => format!("{} is running at {url} (pid {})", m.name, running.pid),
            None => format!("{} is running (pid {})", m.name, running.pid),
        });
        if res.is_ok() {
            if m.destination
                .as_ref()
                .is_some_and(|d| d.adapter.as_deref() == Some("t3code"))
            {
                self.app_tools_changed();
            }
            self.push_app_changed(&m.id, m.role == Role::Agent);
        }
        Ok(from_result(res))
    }

    fn rpc_app_stop(&self, params: &Value) -> Result<Value, String> {
        let id = require_id(params, "id")?;
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .listings
            .get(id)
            .map(|l| &l.manifest)
            .ok_or_else(|| format!("unknown app {id:?}"))?;
        let engine = self.rpc_engine()?;
        self.drop_t3_client(&m.id);
        let res = engine.stop(m).map(|stopped| {
            if stopped {
                format!("Stopped {}.", m.name)
            } else {
                format!("{} was not running.", m.name)
            }
        });
        if res.is_ok() {
            if m.destination
                .as_ref()
                .is_some_and(|d| d.adapter.as_deref() == Some("t3code"))
            {
                self.app_tools_changed();
            }
            self.push_app_changed(&m.id, m.role == Role::Agent);
        }
        Ok(from_result(res))
    }

    fn rpc_app_open(&self, params: &Value) -> Result<Value, String> {
        let id = require_id(params, "id")?;
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .listings
            .get(id)
            .map(|l| &l.manifest)
            .ok_or_else(|| format!("unknown app {id:?}"))?;
        let engine = self.rpc_engine()?;
        let res = engine.show(m).map(|shown| match shown {
            Some(r) => format!("Opened {} (pid {})", m.name, r.pid),
            None => format!("Asked the existing {} instance to open its window.", m.name),
        });
        if res.is_ok() {
            self.push_app_changed(&m.id, m.role == Role::Agent);
        }
        Ok(from_result(res))
    }

    fn rpc_app_logs(&self, params: &Value) -> Result<Value, String> {
        let id = require_id(params, "id")?;
        let lines = params["lines"]
            .as_u64()
            .map(|n| n.clamp(1, 5000) as usize)
            .unwrap_or(200);
        Ok(from_result(apps::tail(&self.paths.log_file(id), lines)))
    }

    fn rpc_agent_setup(&self, params: &Value) -> Result<Value, String> {
        let id = require_id(params, "id")?;
        let Some(d) = agents::descriptor(id) else {
            return Ok(engine_err(anyhow::anyhow!(
                "no coding agent {id:?} that OpenAgora can set up (claude-code, codex, opencode); for another one, see: openagora agents add --help"
            )));
        };
        let found = agents::find(d);
        if found.exe.is_none() {
            return Ok(engine_err(anyhow::anyhow!(
                "{} isn't installed on this computer (see {})",
                d.name,
                d.homepage
            )));
        }
        let res = (|| -> Result<String> {
            let exe = paths::install_stable_exe(&self.paths)?;
            let mut entry = audit::Entry::new("user", "agent_setup", id);
            entry.decision = "confirmed".into();
            entry.via = Some("OpenAgora desktop".into());
            let ran = agents::set_up(&found, &exe);
            entry.outcome = match &ran {
                Ok(ran) => ran.clone(),
                Err(e) => format!("failed: {e:#}"),
            };
            audit::record(&self.paths, &entry)?;
            ran?;
            agents::mark_set_up(&self.paths, id)?;
            let mut out = format!(
                "{} can now read what Sunday sends it (ask it: \"what did Sunday send me?\").",
                d.name
            );
            if d.id == "claude-code" {
                let mut hook_entry = audit::Entry::new("user", "agent_hook", id);
                hook_entry.decision = "confirmed".into();
                hook_entry.via = Some("OpenAgora desktop".into());
                match agents::claude_hook::install(&found, &self.paths, &exe) {
                    Ok(ran) => {
                        hook_entry.outcome = ran.join("; ");
                        out.push_str("\nIt also hears about new items with your next prompt (restart open Claude Code sessions, or run /reload-plugins in them).");
                    }
                    Err(e) => {
                        hook_entry.outcome = format!("failed: {e:#}");
                    }
                }
                audit::record(&self.paths, &hook_entry)?;
            }
            Ok(out)
        })();
        Ok(from_result(res))
    }

    fn rpc_agent_remove(&self, params: &Value) -> Result<Value, String> {
        let id = require_id(params, "id")?;
        let Some(d) = agents::descriptor(id) else {
            return Ok(engine_err(anyhow::anyhow!(
                "no coding agent {id:?} that OpenAgora can set up"
            )));
        };
        let found = agents::find(d);
        if agents::remove_args(&found).is_none() {
            return Ok(engine_err(anyhow::anyhow!(
                "{}",
                agents::remove_by_hand(&found)
            )));
        }
        let res = (|| -> Result<String> {
            let mut entry = audit::Entry::new("user", "agent_remove", id);
            entry.decision = "confirmed".into();
            entry.via = Some("OpenAgora desktop".into());
            let ran = agents::remove(&found);
            let mut outcome = match &ran {
                Ok(ran) => ran.clone(),
                Err(e) => format!("failed: {e:#}"),
            };
            if d.id == "claude-code" && agents::claude_hook::marketplace_dir(&self.paths).exists() {
                for result in agents::claude_hook::uninstall(&found) {
                    match result {
                        Ok(ran) => outcome.push_str(&format!("; {ran}")),
                        Err(e) => outcome.push_str(&format!("; {e:#}")),
                    }
                }
                let _ = fs::remove_dir_all(agents::claude_hook::marketplace_dir(&self.paths));
            }
            entry.outcome = outcome;
            audit::record(&self.paths, &entry)?;
            ran?;
            agents::mark_removed(&self.paths, id)?;
            Ok(format!("{} no longer has OpenAgora's MCP server.", d.name))
        })();
        Ok(from_result(res))
    }

    fn rpc_connection_disconnect(&self, params: &Value) -> Result<Value, String> {
        let app = require_id(params, "app")?;
        let res = (|| -> Result<String> {
            let removed = connections::remove(&self.paths, app)?;
            self.drop_t3_client(app);
            if removed {
                self.app_tools_changed();
            }
            record_user_audit(
                self,
                "disconnect",
                app,
                None,
                if removed {
                    "forgotten"
                } else {
                    "not connected"
                },
            );
            Ok(if removed {
                format!(
                    "OpenAgora forgot its sign-in to {app}. The app may still list OpenAgora among its connections until you remove it there."
                )
            } else {
                format!("OpenAgora wasn't connected to {app}.")
            })
        })();
        Ok(from_result(res))
    }

    fn rpc_memory_status(&self) -> Result<Value, String> {
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .agent()
            .ok_or_else(|| "this catalog has no personal agent".to_string())?;
        let engine = self.rpc_engine()?;
        let status = memory::status(&engine, &catalog, m).map_err(|e| format!("{e:#}"))?;
        serde_json::to_value(status).map_err(|e| format!("{e:#}"))
    }

    fn rpc_memory_use(&self, params: &Value) -> Result<Value, String> {
        let provider = params["provider"]
            .as_str()
            .filter(|p| *p == "holographic")
            .ok_or_else(|| "unknown memory provider".to_string())?;
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .agent()
            .ok_or_else(|| "this catalog has no personal agent".to_string())?;
        let engine = self.rpc_engine()?;
        let res = (|| -> Result<String> {
            let done = memory::use_provider(&engine, m, provider);
            let outcome = match &done {
                Ok(()) => "ok".into(),
                Err(e) => format!("failed: {e:#}"),
            };
            record_user_audit(
                self,
                "memory_provider",
                provider,
                Some("confirmed"),
                outcome,
            );
            done?;
            Ok(format!(
                "Sunday now remembers with {provider}. Start a new Sunday session to pick it up."
            ))
        })();
        Ok(from_result(res))
    }

    fn rpc_memory_off(&self) -> Result<Value, String> {
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .agent()
            .ok_or_else(|| "this catalog has no personal agent".to_string())?;
        let engine = self.rpc_engine()?;
        let res = memory::memory_off(&engine, m).map(|()| {
            record_user_audit(self, "memory_provider", "off", Some("confirmed"), "ok");
            "Sunday uses Hermes's built-in memory only.".to_string()
        });
        Ok(from_result(res))
    }

    fn rpc_memory_digest(&self, params: &Value) -> Result<Value, String> {
        let on = params["on"]
            .as_bool()
            .ok_or_else(|| "invalid choice".to_string())?;
        let catalog = self.catalog().map_err(|e| format!("{e:#}"))?;
        let m = catalog
            .agent()
            .ok_or_else(|| "this catalog has no personal agent".to_string())?;
        let engine = self.rpc_engine()?;
        let res = if on {
            let agents = memory::readable_agents(&engine, &catalog);
            let names: Vec<&str> = agents.iter().map(|(_, n)| n.as_str()).collect();
            memory::digest_on(&engine, m, &agents).map(|()| {
                let outcome = if names.is_empty() {
                    "on".into()
                } else {
                    format!("on, reading {}", names.join(", "))
                };
                record_user_audit(self, "memory_digest", "on", Some("confirmed"), outcome);
                "Sunday's memory digest is on (every two hours while OpenAgora runs).".to_string()
            })
        } else {
            memory::digest_off(&self.paths).map(|()| {
                record_user_audit(self, "memory_digest", "off", Some("confirmed"), "off");
                "Sunday's memory digest is off.".to_string()
            })
        };
        Ok(from_result(res))
    }

    fn rpc_sessions_revoke(&self, params: &Value) -> Result<Value, String> {
        let agent = require_id(params, "agent")?;
        let res = memory::revoke_sessions(&self.paths, agent).map(|removed| {
            record_user_audit(
                self,
                "revoke_sessions",
                agent,
                Some("confirmed"),
                format!("{removed} grants"),
            );
            format!("Sunday asks again before reading your {agent} sessions.")
        });
        Ok(from_result(res))
    }

    fn rpc_broker_revoke(&self, params: &Value) -> Result<Value, String> {
        let key = require_nonempty_arg(params, "key")?;
        let client = match params.get("client").and_then(Value::as_str) {
            Some(c) if valid_id(c) => Some(c),
            Some(c) => return Err(format!("invalid client {c:?}")),
            None => None,
        };
        let destination = match params.get("destination").and_then(Value::as_str) {
            Some(d) if valid_id(d) => Some(d),
            Some(d) => return Err(format!("invalid destination {d:?}")),
            None => None,
        };
        let res = broker::revoke_where(&self.paths, key, client, destination).map(|removed| {
            record_user_audit(self, "revoke", key, None, format!("{removed} grant(s)"));
            if removed == 0 {
                format!("Nothing was allowed for {key}.")
            } else if client.is_none() && destination.is_none() {
                format!("Sunday may no longer see {key}.")
            } else {
                format!("Took back {removed} permission(s) for {key}.")
            }
        });
        Ok(from_result(res))
    }

    fn rpc_never_add(&self, params: &Value) -> Result<Value, String> {
        let name = require_nonempty_arg(params, "name")?.to_string();
        let app = params
            .get("app")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && !s.contains('\0'))
            .map(str::to_string);
        let title = params
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && !s.contains('\0'))
            .map(str::to_string);
        let rule = broker::Rule {
            name: name.clone(),
            apps: app.into_iter().collect(),
            titles: title.into_iter().collect(),
        };
        let res = broker::add_rule(&self.paths, rule).map(|()| {
            record_user_audit(self, "never_add", &name, None, "");
            format!("OpenAgora will never capture {name}.")
        });
        Ok(from_result(res))
    }

    fn rpc_never_remove(&self, params: &Value) -> Result<Value, String> {
        let name = require_nonempty_arg(params, "name")?;
        let res = broker::remove_rule(&self.paths, name).map(|removed| {
            if removed {
                record_user_audit(self, "never_remove", name, None, "");
                format!("Removed {name} from your never-capture list.")
            } else {
                format!("Your never-capture list has no {name}.")
            }
        });
        Ok(from_result(res))
    }

    fn rpc_background_status(&self) -> Result<Value, String> {
        let settings = history::settings(&self.paths);
        history::prune(&self.paths, state::now(), settings.keep_days)
            .map_err(|e| format!("{e:#}"))?;
        let status = history::status(&self.paths).map_err(|e| format!("{e:#}"))?;
        serde_json::to_value(status).map_err(|e| format!("{e:#}"))
    }

    fn rpc_background_turn(&self, params: &Value) -> Result<Value, String> {
        let on = params["on"]
            .as_bool()
            .ok_or_else(|| "invalid choice".to_string())?;
        let res = if on {
            let keep = history::settings(&self.paths).keep_days;
            history::update(&self.paths, |s| {
                s.on = true;
                s.paused_until = None;
            })
            .map(|settings| {
                self.tell_window_about_background(&settings, state::now());
                record_user_audit(
                    self,
                    "background",
                    "on",
                    Some("confirmed"),
                    format!("on, keeping {keep} days"),
                );
                format!("Background mode is on: OpenAgora keeps what your allowed apps show for {keep} days.")
            })
        } else {
            history::update(&self.paths, |s| {
                s.on = false;
                s.paused_until = None;
            })
            .map(|settings| {
                self.tell_window_about_background(&settings, state::now());
                record_user_audit(self, "background", "off", Some("confirmed"), "off");
                "Background mode is off. What it kept stays until it expires; `openagora background clear` deletes it now.".to_string()
            })
        };
        if res.is_ok() {
            self.push_desktop("background/changed", json!({}));
        }
        Ok(from_result(res))
    }

    fn rpc_background_pause(&self, params: &Value) -> Result<Value, String> {
        let minutes = params.get("minutes").and_then(Value::as_u64);
        if let Some(m) = minutes
            && (m == 0 || m > 7 * 24 * 60)
        {
            return Err("invalid pause".to_string());
        }
        let now = state::now();
        let until = match minutes {
            Some(m) => now
                .saturating_add(m.saturating_mul(60))
                .min(history::UNTIL_RESUMED),
            None => history::UNTIL_RESUMED,
        };
        let res = history::update(&self.paths, |s| s.paused_until = Some(until)).map(|settings| {
            self.tell_window_about_background(&settings, now);
            record_user_audit(
                self,
                "background",
                "pause",
                Some("confirmed"),
                match minutes {
                    Some(m) => format!("for {m} minutes"),
                    None => "until resumed".into(),
                },
            );
            if !settings.on {
                "Background mode is off anyway.".to_string()
            } else if let Some(m) = minutes {
                format!("Background mode is paused for {m} minutes.")
            } else {
                "Background mode is paused until you resume it.".to_string()
            }
        });
        if res.is_ok() {
            self.push_desktop("background/changed", json!({}));
        }
        Ok(from_result(res))
    }

    fn rpc_background_resume(&self) -> Result<Value, String> {
        let res = history::update(&self.paths, |s| s.paused_until = None).map(|settings| {
            self.tell_window_about_background(&settings, state::now());
            record_user_audit(self, "background", "resume", Some("confirmed"), "resumed");
            "Background mode is no longer paused.".to_string()
        });
        if res.is_ok() {
            self.push_desktop("background/changed", json!({}));
        }
        Ok(from_result(res))
    }

    fn rpc_background_clear(&self) -> Result<Value, String> {
        let res = history::clear(&self.paths).map(|removed| {
            record_user_audit(
                self,
                "background",
                "clear",
                Some("confirmed"),
                format!("{removed} captures deleted"),
            );
            format!("Deleted {removed} captures.")
        });
        if res.is_ok() {
            self.push_desktop("background/changed", json!({}));
        }
        Ok(from_result(res))
    }

    fn rpc_background_keep(&self, params: &Value) -> Result<Value, String> {
        let days_u64 = params["days"]
            .as_u64()
            .ok_or_else(|| "keep captures for 1 to 30 days".to_string())?;
        let days = history::check_keep(days_u64.min(u32::MAX as u64) as u32)
            .map_err(|e| format!("{e:#}"))?;
        let res = history::update(&self.paths, |s| s.keep_days = days).and_then(|settings| {
            self.tell_window_about_background(&settings, state::now());
            let removed = history::prune(&self.paths, state::now(), days)?;
            record_user_audit(
                self,
                "background",
                "keep",
                Some("confirmed"),
                format!("{days} days"),
            );
            Ok(format!(
                "Background mode keeps captures for {days} days{}.",
                if removed > 0 {
                    format!(" ({removed} older ones deleted)")
                } else {
                    String::new()
                }
            ))
        });
        if res.is_ok() {
            self.push_desktop("background/changed", json!({}));
        }
        Ok(from_result(res))
    }
}

const GATEWAY_POLL_INTERVAL: Duration = Duration::from_secs(10);

/// Lightweight fingerprint of daemon-visible disk and process state so
/// capability-aware desktops receive push notifications without CLI polling.
pub(crate) struct StateSnapshot {
    catalog: u64,
    sunday: u64,
    sunday_gateway: u64,
    background: u64,
    agent_port: Option<u16>,
    last_gateway_poll: Option<Instant>,
}

fn hash_meta(h: &mut std::collections::hash_map::DefaultHasher, path: &Path) {
    match fs::metadata(path) {
        Ok(m) => {
            true.hash(h);
            m.len().hash(h);
            m.modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .hash(h);
        }
        Err(_) => false.hash(h),
    }
}

fn dir_stamp(dir: &Path) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut names: Vec<_> = entries.flatten().collect();
    names.sort_by_key(|e| e.file_name());
    for entry in names {
        entry.file_name().hash(&mut h);
        hash_meta(&mut h, &entry.path());
    }
    h.finish()
}

fn run_liveness_stamp(run_dir: &Path, agent_id: Option<&str>) -> (u64, bool, Option<u16>) {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    let mut agent_alive = false;
    let mut agent_port = None;
    let Ok(entries) = fs::read_dir(run_dir) else {
        return (0, false, None);
    };
    let mut names: Vec<_> = entries.flatten().collect();
    names.sort_by_key(|e| e.file_name());
    for entry in names {
        let path = entry.path();
        if path.extension().is_none_or(|e| e != "toml") {
            continue;
        }
        entry.file_name().hash(&mut h);
        hash_meta(&mut h, &path);
        if let Ok(Some(running)) = state::read::<Running>(&path) {
            let alive = process::alive(running.pid);
            running.pid.hash(&mut h);
            alive.hash(&mut h);
            if alive
                && agent_id.is_some_and(|id| path.file_stem().and_then(|s| s.to_str()) == Some(id))
            {
                agent_alive = true;
                agent_port = running.port;
            }
        }
    }
    (h.finish(), agent_alive, agent_port)
}

pub(crate) fn poll_state_changes(gateway: &Gateway, prev: &mut Option<StateSnapshot>) {
    if !gateway.desktop_supports_push() {
        *prev = None;
        return;
    }
    let paths = &gateway.paths;
    let catalog_doc = gateway.catalog().ok();
    let agent_manifest = catalog_doc.as_ref().and_then(|c| c.agent());
    let agent_id = agent_manifest.map(|m| m.id.as_str());

    let state_stamp = dir_stamp(&paths.root.join("state"));
    let (run_stamp, agent_alive, agent_port) =
        run_liveness_stamp(&paths.root.join("run"), agent_id);

    let mut catalog_hasher = std::collections::hash_map::DefaultHasher::new();
    state_stamp.hash(&mut catalog_hasher);
    run_stamp.hash(&mut catalog_hasher);
    let catalog = catalog_hasher.finish();

    let mut sunday_hasher = std::collections::hash_map::DefaultHasher::new();
    let mut sunday_gateway = 0u64;
    let mut last_gateway_poll = None;
    if let Some(m) = agent_manifest {
        agent_alive.hash(&mut sunday_hasher);
        agent_port.hash(&mut sunday_hasher);
        hash_meta(&mut sunday_hasher, &paths.state_file(&m.id));
        hash_meta(&mut sunday_hasher, &paths.run_file(&m.id));
        hash_meta(&mut sunday_hasher, &paths.agent_profile_file(&m.id));
        if let Ok(Some(saved)) =
            state::read::<state::AgentProfile>(&paths.agent_profile_file(&m.id))
        {
            hash_meta(&mut sunday_hasher, &Path::new(&saved.dir).join("SOUL.md"));
            hash_meta(
                &mut sunday_hasher,
                &Path::new(&saved.dir).join("config.yaml"),
            );
        }
        if let Some(port) = agent_port {
            let should_poll = prev.as_ref().is_none_or(|p| {
                p.agent_port != Some(port)
                    || p.last_gateway_poll
                        .is_none_or(|t| t.elapsed() >= GATEWAY_POLL_INTERVAL)
            });
            if should_poll {
                let mut gw_hasher = std::collections::hash_map::DefaultHasher::new();
                let profile = m.profile.as_deref().unwrap_or("default");
                if let Some(status) =
                    crate::http::get_json(port, &format!("/api/status?profile={profile}"))
                {
                    true.hash(&mut gw_hasher);
                    status["gateway_running"].as_bool().hash(&mut gw_hasher);
                    status["gateway_state"].as_str().hash(&mut gw_hasher);
                    status["gateway_platforms"].to_string().hash(&mut gw_hasher);
                } else {
                    false.hash(&mut gw_hasher);
                }
                sunday_gateway = gw_hasher.finish();
                last_gateway_poll = Some(Instant::now());
            } else if let Some(p) = prev.as_ref() {
                sunday_gateway = p.sunday_gateway;
                last_gateway_poll = p.last_gateway_poll;
            }
        }
    }
    let sunday = sunday_hasher.finish();

    let mut bg_hasher = std::collections::hash_map::DefaultHasher::new();
    let history_dir = paths.root.join("history");
    hash_meta(&mut bg_hasher, &history_dir.join("settings.toml"));
    hash_meta(&mut bg_hasher, &history_dir.join("history.db"));
    hash_meta(&mut bg_hasher, &history_dir.join("history.db-wal"));
    let background = bg_hasher.finish();

    let next = StateSnapshot {
        catalog,
        sunday,
        sunday_gateway,
        background,
        agent_port,
        last_gateway_poll,
    };
    if let Some(old) = prev {
        if old.catalog != next.catalog {
            gateway.push_desktop("catalog/changed", json!({}));
        }
        if old.sunday != next.sunday || old.sunday_gateway != next.sunday_gateway {
            gateway.push_desktop("sunday/changed", json!({}));
        }
        if old.background != next.background {
            gateway.tell_window_about_background(&history::settings(paths), state::now());
            gateway.push_desktop("background/changed", json!({}));
        }
    }
    *prev = Some(next);
}

struct RpcBusyGuard<'a> {
    gateway: &'a Gateway,
    id: String,
}

impl Drop for RpcBusyGuard<'_> {
    fn drop(&mut self) {
        self.gateway.busy.lock().unwrap().remove(&self.id);
    }
}
