//! Sunday's profile, end to end, against a fake Hermes: OpenAgora only ever
//! touches Hermes's `sunday` profile.
#![cfg(unix)]

mod common;

use std::fs;
use std::os::unix::process::CommandExt;
use std::process::Command;

use common::{Env, stderr, stdout};

fn has_python() -> bool {
    Command::new("python3").arg("--version").output().is_ok()
}

/// Every Hermes call OpenAgora made either names Sunday's profile or manages
/// that profile by name. None aims at any other profile.
fn assert_only_sunday(env: &Env) {
    for call in env.hermes_calls() {
        let allowed = call.starts_with("-p sunday ")
            || call == "--version"
            || call.starts_with("profile create sunday ")
            || call == "profile delete sunday --yes"
            || call == "profile purge-identity sunday"
            || call == "update";
        assert!(allowed, "unexpected Hermes call: {call}");
    }
}

#[test]
fn fresh_install_sets_up_sunday_and_opens_its_dashboard() {
    if !has_python() {
        eprintln!("python3 not found; skipping");
        return;
    }
    let env = Env::new();
    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["hermes"], serde_json::Value::Null);
    assert_eq!(status["setup"], "unknown");

    env.ok(&["install", "hermes", "--yes"]);
    assert!(env.home.join("installer-ran").exists());
    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["installed"], true);
    assert_eq!(status["adopted"], false);
    assert_eq!(status["ask_how_to_start"], false);
    assert_eq!(status["setup"], "missing");

    // The profile has to exist before Sunday starts for the first time.
    let early = env.run(&["start", "hermes"]);
    assert!(!early.status.success());
    assert!(
        stderr(&early).contains("Sunday isn't set up yet"),
        "{}",
        stderr(&early)
    );

    // OpenAgora installed Hermes itself, so there is no earlier setup to bring.
    let out = env.ok(&["sunday", "setup"]);
    assert!(out.contains("profiles/sunday"), "{out}");
    assert!(
        env.hermes_calls()
            .contains(&"profile create sunday --no-alias".to_string())
    );
    let soul = fs::read_to_string(env.sunday_dir().join("SOUL.md")).unwrap();
    assert!(
        soul.starts_with("<!-- openagora:sunday:begin -->"),
        "{soul}"
    );
    assert!(soul.contains("Your name is Sunday"));
    // Sunday says what it is built on, and who made it.
    assert!(soul.contains("built on Hermes Agent, the open-source agent by Nous Research"));
    // Hermes's seeded text is kept under the block.
    assert!(soul.contains("You are Hermes Agent, built by Nous Research."));

    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["setup"], "ready");
    assert_eq!(status["version"], "0.21.6");
    assert_eq!(status["version_ok"], true);

    let started = env.ok(&["start", "hermes"]);
    let url = started
        .split_whitespace()
        .find(|w| w.starts_with("http://127.0.0.1:"))
        .expect("start prints the dashboard address")
        .to_string();
    let page = Command::new("curl").args(["-fsS", &url]).output().unwrap();
    assert!(stdout(&page).contains("Hermes dashboard for sunday"));
    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["dashboard"], "running");
    assert_eq!(status["url"], url.as_str());
    // Hermes owns the messaging gateway; OpenAgora shows what Hermes reports.
    assert_eq!(status["gateway"]["running"], false);
    assert_eq!(status["gateway"]["state"], "stopped");
    env.ok(&["stop", "hermes"]);
    assert_only_sunday(&env);
}

#[test]
fn an_existing_hermes_is_used_as_it_is_and_left_unchanged() {
    let env = Env::new();
    env.install_hermes_by_hand();
    env.existing_hermes_setup();
    let before = env.snapshot_outside_sunday();

    // Installing from the store records the Hermes that is already here.
    let out = env.ok(&["install", "hermes", "--yes"]);
    assert!(!env.home.join("installer-ran").exists(), "{out}");
    let listing = env.json(&["catalog", "--json"]);
    assert_eq!(listing[0]["adopted"], true);
    assert_eq!(listing[0]["present"], true);

    // Someone who already uses Hermes has to choose how Sunday starts.
    let undecided = env.run(&["sunday", "setup"]);
    assert!(!undecided.status.success());
    assert!(
        stderr(&undecided).contains("choose how Sunday starts"),
        "{}",
        stderr(&undecided)
    );
    assert!(!env.sunday_dir().exists());

    env.ok(&["sunday", "setup", "--clone"]);
    assert!(
        env.hermes_calls()
            .contains(&"profile create sunday --no-alias --clone".to_string())
    );
    // The clone brings settings and memory, but the bot stays with the user's Hermes.
    let sunday_env = fs::read_to_string(env.sunday_dir().join(".env")).unwrap();
    assert!(sunday_env.contains("OPENROUTER_API_KEY"));
    assert!(!sunday_env.contains("TELEGRAM_BOT_TOKEN"));
    let soul = fs::read_to_string(env.sunday_dir().join("SOUL.md")).unwrap();
    assert!(soul.starts_with("<!-- openagora:sunday:begin -->"));
    assert!(
        soul.ends_with("You are Jarvis. Speak like a butler.\n"),
        "{soul}"
    );

    assert_eq!(env.snapshot_outside_sunday(), before);
    assert_only_sunday(&env);
}

#[test]
fn bringing_messaging_bots_is_the_users_explicit_choice() {
    let env = Env::new();
    env.install_hermes_by_hand();
    env.existing_hermes_setup();
    let before = env.snapshot_outside_sunday();
    env.ok(&["sunday", "setup", "--clone", "--clone-channels"]);
    assert!(
        env.hermes_calls()
            .contains(&"profile create sunday --no-alias --clone --clone-channels".to_string())
    );
    let sunday_env = fs::read_to_string(env.sunday_dir().join(".env")).unwrap();
    assert!(sunday_env.contains("TELEGRAM_BOT_TOKEN"));
    assert_eq!(env.snapshot_outside_sunday(), before);
}

#[test]
fn an_old_hermes_is_updated_with_its_own_command_first() {
    let mut env = Env::new();
    env.install_hermes_by_hand();
    env.set_hermes_version("0.20.2");
    let too_old = env.run(&["sunday", "setup", "--fresh"]);
    assert!(!too_old.status.success());
    let err = stderr(&too_old);
    assert!(
        err.contains("0.21.3") && err.contains("openagora update hermes"),
        "{err}"
    );
    assert!(!env.sunday_dir().exists());

    env.env("FAKE_UPDATE_TO", "0.21.4");
    env.ok(&["update", "hermes", "--yes"]);
    assert!(env.hermes_calls().contains(&"update".to_string()));
    env.ok(&["sunday", "setup", "--fresh"]);
    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["version"], "0.21.4");
    assert_only_sunday(&env);
}

#[test]
fn removing_sunday_deletes_only_its_profile() {
    let env = Env::new();
    env.install_hermes_by_hand();
    env.existing_hermes_setup();
    let before = env.snapshot_outside_sunday();
    env.ok(&["sunday", "setup", "--clone"]);
    assert!(env.sunday_dir().exists());

    // Removal asks first; without a terminal only --yes proceeds.
    let unconfirmed = env.run(&["uninstall", "hermes"]);
    assert!(!unconfirmed.status.success());
    assert!(stderr(&unconfirmed).contains("Remove Sunday?"));
    assert!(env.sunday_dir().exists());

    let out = env.ok(&["uninstall", "hermes", "--yes"]);
    assert!(
        out.contains("Removed Sunday. Hermes is still installed."),
        "{out}"
    );
    assert!(
        env.hermes_calls()
            .contains(&"profile delete sunday --yes".to_string())
    );
    assert!(!env.sunday_dir().exists());
    assert!(env.home.join(".local/bin/hermes").exists());
    assert_eq!(env.snapshot_outside_sunday(), before);

    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["installed"], false);
    assert_eq!(status["setup"], "missing");
    assert!(
        status["hermes"]
            .as_str()
            .unwrap()
            .ends_with(".local/bin/hermes")
    );
    assert_only_sunday(&env);
}

#[test]
fn sunday_can_be_removed_and_recreated_repeatedly() {
    let env = Env::new();
    env.install_hermes_by_hand();
    env.existing_hermes_setup();
    let before = env.snapshot_outside_sunday();
    for _ in 0..2 {
        env.ok(&["sunday", "setup", "--fresh"]);
        env.ok(&["start", "hermes"]);
        assert_eq!(
            env.json(&["sunday", "status", "--json"])["dashboard"],
            "running"
        );
        env.ok(&["uninstall", "hermes", "--yes"]);
        assert_eq!(
            env.json(&["sunday", "status", "--json"])["setup"],
            "missing"
        );
        assert_eq!(env.snapshot_outside_sunday(), before);
    }
}

#[test]
fn externally_deleted_profile_is_recreated_without_stale_connections() {
    let env = Env::new();
    env.ok(&["install", "hermes", "--yes"]);
    env.ok(&["sunday", "setup"]);
    let record = env.data.join("state/hermes.profile.toml");
    let saved = fs::read_to_string(&record)
        .unwrap()
        .replace("connected = false", "connected = true");
    fs::write(&record, saved).unwrap();
    fs::remove_dir_all(env.sunday_dir()).unwrap();
    assert_eq!(
        env.json(&["sunday", "status", "--json"])["setup"],
        "missing"
    );
    env.ok(&["sunday", "setup"]);
    assert_eq!(
        env.json(&["sunday", "status", "--json"])["connected"],
        false
    );
    env.ok(&["start", "hermes"]);
    env.ok(&["stop", "hermes"]);
}

#[test]
fn externally_deleted_hermes_can_be_reinstalled_with_its_profile_preserved() {
    let env = Env::new();
    env.ok(&["install", "hermes", "--yes"]);
    env.ok(&["sunday", "setup"]);
    fs::write(
        env.sunday_dir().join("memories/MEMORY.md"),
        "Keep my memory",
    )
    .unwrap();
    fs::remove_file(env.home.join(".local/bin/hermes")).unwrap();
    let status = env.json(&["sunday", "status", "--json"]);
    assert!(status["hermes"].is_null());
    assert_eq!(status["setup"], "unknown");
    env.ok(&["install", "hermes", "--yes"]);
    assert_eq!(env.json(&["sunday", "status", "--json"])["setup"], "ready");
    assert_eq!(
        fs::read_to_string(env.sunday_dir().join("memories/MEMORY.md")).unwrap(),
        "Keep my memory"
    );
    env.ok(&["start", "hermes"]);
    env.ok(&["stop", "hermes"]);
}

#[test]
fn a_replacement_profile_is_not_claimed_or_deleted_by_a_stale_record() {
    let env = Env::new();
    env.ok(&["install", "hermes", "--yes"]);
    env.ok(&["sunday", "setup"]);
    fs::remove_dir_all(env.sunday_dir()).unwrap();
    fs::create_dir_all(env.sunday_dir()).unwrap();
    fs::write(env.sunday_dir().join("config.yaml"), "model: mine").unwrap();
    assert_eq!(
        env.json(&["sunday", "status", "--json"])["setup"],
        "foreign"
    );
    let setup = env.run(&["sunday", "setup"]);
    assert!(!setup.status.success());
    assert!(stderr(&setup).contains("--use-existing"));
    assert!(!env.run(&["start", "hermes"]).status.success());
    env.ok(&["uninstall", "hermes", "--yes"]);
    assert_eq!(
        fs::read_to_string(env.sunday_dir().join("config.yaml")).unwrap(),
        "model: mine"
    );
}

#[test]
fn a_sunday_profile_openagora_did_not_create_is_left_alone() {
    let env = Env::new();
    env.install_hermes_by_hand();
    env.existing_hermes_setup();
    let theirs = env.sunday_dir();
    fs::create_dir_all(&theirs).unwrap();
    fs::write(theirs.join("config.yaml"), "model:\n  default: mine\n").unwrap();

    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["setup"], "foreign");
    let refused = env.run(&["sunday", "setup", "--fresh"]);
    assert!(!refused.status.success());
    assert!(
        stderr(&refused).contains("--use-existing"),
        "{}",
        stderr(&refused)
    );

    // Removing Sunday never deletes a profile OpenAgora didn't set up.
    env.ok(&["adopt", "hermes"]);
    let out = env.ok(&["uninstall", "hermes", "--yes"]);
    assert!(out.contains("wasn't created by OpenAgora"), "{out}");
    assert!(theirs.join("config.yaml").exists());
    assert!(
        !env.hermes_calls()
            .iter()
            .any(|c| c.starts_with("profile delete"))
    );

    // With the user's go-ahead it becomes Sunday's.
    env.ok(&["sunday", "setup", "--use-existing"]);
    let soul = fs::read_to_string(theirs.join("SOUL.md")).unwrap();
    assert!(soul.contains("Your name is Sunday"));
    assert_eq!(
        fs::read_to_string(theirs.join("config.yaml")).unwrap(),
        "model:\n  default: mine\n"
    );
}

#[test]
fn adopting_an_app_never_runs_its_installer_or_uninstaller() {
    let env = Env::new();
    let missing = env.run(&["adopt", "hermes"]);
    assert!(!missing.status.success());
    assert!(stderr(&missing).contains("not on this computer"));

    env.install_hermes_by_hand();
    let out = env.ok(&["adopt", "hermes"]);
    assert!(out.contains("use it as it is"), "{out}");
    assert!(!env.home.join("installer-ran").exists());
    env.ok(&["uninstall", "hermes", "--yes"]);
    assert!(env.home.join(".local/bin/hermes").exists());
}

#[test]
fn a_hermes_an_earlier_openagora_installed_asks_how_sunday_starts() {
    // OpenAgora 0.3 installed Hermes and opened its default profile, where the
    // user may well have set up a model. Sunday mustn't start fresh unasked.
    let env = Env::new();
    env.install_hermes_by_hand();
    env.existing_hermes_setup();
    fs::create_dir_all(env.data.join("state")).unwrap();
    fs::write(
        env.data.join("state/hermes.toml"),
        "id = \"hermes\"\ninstalled_at = 1760000000\nassets = []\n",
    )
    .unwrap();
    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["installed"], true);
    assert_eq!(status["ask_how_to_start"], true);
    let undecided = env.run(&["sunday", "setup"]);
    assert!(!undecided.status.success());
    assert!(stderr(&undecided).contains("choose how Sunday starts"));
    env.ok(&["sunday", "setup", "--clone"]);
}

#[test]
fn a_dashboard_an_earlier_openagora_started_is_replaced() {
    if !has_python() {
        eprintln!("python3 not found; skipping");
        return;
    }
    let env = Env::new();
    env.install_hermes_by_hand();
    env.ok(&["sunday", "setup", "--fresh"]);
    // A dashboard started without Sunday's profile, as OpenAgora 0.3 did.
    let mut old = Command::new("sleep")
        .arg("60")
        .process_group(0)
        .spawn()
        .unwrap();
    fs::create_dir_all(env.data.join("run")).unwrap();
    fs::write(
        env.data.join("run/hermes.toml"),
        format!(
            "pid = {}\nport = 9\nurl = \"http://127.0.0.1:9/\"\nstarted_at = 1760000000\n",
            old.id()
        ),
    )
    .unwrap();
    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["dashboard"], "stopped");

    let started = env.ok(&["start", "hermes"]);
    assert!(!started.contains("http://127.0.0.1:9/"), "{started}");
    assert!(
        old.wait().unwrap().code().is_none(),
        "the old dashboard was stopped"
    );
    let status = env.json(&["sunday", "status", "--json"]);
    assert_eq!(status["dashboard"], "running");
    env.ok(&["stop", "hermes"]);
}

#[test]
fn hermes_partial_deletion_uses_its_supported_identity_cleanup_then_recreates() {
    let mut env = Env::new();
    env.env("FAKE_DELETE_IDENTITY_PENDING", "1");
    env.ok(&["install", "hermes", "--yes"]);
    env.ok(&["sunday", "setup"]);
    env.ok(&["uninstall", "hermes", "--yes"]);
    assert!(!env.hermes_root().join(".identity-pending").exists());
    assert!(
        env.hermes_calls()
            .contains(&"profile purge-identity sunday".into())
    );
    env.ok(&["sunday", "setup", "--fresh"]);
    assert_eq!(env.json(&["sunday", "status", "--json"])["setup"], "ready");
    assert_only_sunday(&env);
}

#[test]
fn failed_identity_cleanup_stays_retryable_after_the_profile_directory_is_gone() {
    let mut env = Env::new();
    env.env("FAKE_DELETE_IDENTITY_PENDING", "1");
    env.env("FAKE_PURGE_FAIL", "1");
    env.ok(&["install", "hermes", "--yes"]);
    env.ok(&["sunday", "setup"]);
    let failed = env.run(&["uninstall", "hermes", "--yes"]);
    assert!(!failed.status.success());
    assert!(stderr(&failed).contains("identity cleanup"));
    assert!(!env.sunday_dir().exists());
    assert!(
        fs::read_to_string(env.data.join("state/hermes.profile.toml"))
            .unwrap()
            .contains("deletion_pending = true")
    );
    env.env("FAKE_PURGE_FAIL", "0");
    env.ok(&["uninstall", "hermes", "--yes"]);
    assert!(!env.data.join("state/hermes.profile.toml").exists());
    assert!(!env.hermes_root().join(".identity-pending").exists());
    assert_only_sunday(&env);
}

#[test]
fn pending_identity_cleanup_survives_a_missing_hermes_and_retries_during_setup() {
    let mut env = Env::new();
    env.env("FAKE_DELETE_IDENTITY_PENDING", "1");
    env.env("FAKE_PURGE_FAIL", "1");
    env.ok(&["install", "hermes", "--yes"]);
    env.ok(&["sunday", "setup"]);
    assert!(!env.run(&["uninstall", "hermes", "--yes"]).status.success());
    fs::remove_file(env.home.join(".local/bin/hermes")).unwrap();
    let failed = env.run(&["uninstall", "hermes", "--yes"]);
    assert!(!failed.status.success());
    assert!(stderr(&failed).contains("Reinstall Hermes"));
    assert!(env.data.join("state/hermes.profile.toml").exists());
    env.ok(&["install", "hermes", "--yes"]);
    env.env("FAKE_PURGE_FAIL", "0");
    env.ok(&["sunday", "setup", "--fresh"]);
    assert!(!env.hermes_root().join(".identity-pending").exists());
    assert_eq!(env.json(&["sunday", "status", "--json"])["setup"], "ready");
    assert!(
        !fs::read_to_string(env.data.join("state/hermes.profile.toml"))
            .unwrap()
            .contains("deletion_pending = true")
    );
    assert_only_sunday(&env);
}

#[test]
fn report_reflects_live_hermes_version_after_external_upgrade_and_handles_v1_formats() {
    let env = Env::new();
    env.install_hermes_by_hand();

    // SemVer pre-release below MIN_VERSION (`0.21.3-rc.1 < 0.21.3`) must fail setup.
    env.set_hermes_version("0.21.3-rc.1");
    let pre = env.json(&["sunday", "status", "--json"]);
    assert_eq!(pre["version"], "0.21.3-rc.1");
    assert_eq!(pre["version_ok"], false);
    assert!(!env.run(&["sunday", "setup", "--fresh"]).status.success());

    env.set_hermes_version("0.21.6");
    env.ok(&["sunday", "setup", "--fresh"]);
    assert_eq!(
        env.json(&["sunday", "status", "--json"])["version"],
        "0.21.6"
    );

    // Repeated polls while the `hermes` binary `(mtime, len)` hasn't changed
    // must not re-spawn `hermes --version`.
    let version_calls = || {
        env.hermes_calls()
            .into_iter()
            .filter(|c| c == "--version")
            .count()
    };
    let baseline = version_calls();
    for _ in 0..3 {
        assert_eq!(
            env.json(&["sunday", "status", "--json"])["version"],
            "0.21.6"
        );
    }
    assert_eq!(version_calls(), baseline);

    // External Hermes upgrade (binary metadata changed) refreshes once and persists.
    env.set_hermes_version("1.0.0");
    let upgraded = env.json(&["sunday", "status", "--json"]);
    assert_eq!(upgraded["version"], "1.0.0");
    assert_eq!(upgraded["version_ok"], true);
    assert_eq!(upgraded["setup"], "ready");
    assert_eq!(version_calls(), baseline + 1);
    assert_eq!(
        env.json(&["sunday", "status", "--json"])["version"],
        "1.0.0"
    );
    assert_eq!(version_calls(), baseline + 1);

    // Transient `--version` failure after a binary change falls back to saved `version`.
    fs::write(env.hermes_root().join(".fake-version-fail"), "1").unwrap();
    env.bump_hermes_binary_mtime();
    let fallback = env.json(&["sunday", "status", "--json"]);
    assert_eq!(fallback["version"], "1.0.0");
    assert_eq!(fallback["version_ok"], true);
    fs::remove_file(env.hermes_root().join(".fake-version-fail")).unwrap();

    env.set_hermes_version("1.0.0-rc.3");
    let rc = env.json(&["sunday", "status", "--json"]);
    assert_eq!(rc["version"], "1.0.0-rc.3");
    assert_eq!(rc["version_ok"], true);

    // Non-semver dev checkouts leave version unknown without blocking Sunday,
    // and also cache the binary stamp so repeated polls don't re-spawn `--version`.
    env.set_hermes_version("git.abc1234");
    let before_dev = version_calls();
    let dev = env.json(&["sunday", "status", "--json"]);
    assert_eq!(dev["version"], serde_json::Value::Null);
    assert_eq!(dev["version_ok"], serde_json::Value::Null);
    assert_eq!(version_calls(), before_dev + 1);
    assert_eq!(
        env.json(&["sunday", "status", "--json"])["version"],
        serde_json::Value::Null
    );
    assert_eq!(version_calls(), before_dev + 1);
    assert_only_sunday(&env);
}

#[test]
fn sunday_report_skips_version_poll_until_hermes_binary_changes() {
    let env = Env::new();
    env.install_hermes_by_hand();
    env.ok(&["sunday", "setup", "--fresh"]);
    let before = env.json(&["sunday", "status", "--json"]);
    assert_eq!(before["version"], "0.21.6");
    let count_versions = || {
        env.hermes_calls()
            .into_iter()
            .filter(|c| c == "--version")
            .count()
    };
    let initial_calls = count_versions();

    // Unchanged hermes binary: repeated status checks use the cached version
    // without spawning hermes --version again.
    fs::write(env.hermes_root().join(".fake-version"), "0.22.0\n").unwrap();
    assert_eq!(
        env.json(&["sunday", "status", "--json"])["version"],
        "0.21.6"
    );
    assert_eq!(
        env.json(&["sunday", "status", "--json"])["version"],
        "0.21.6"
    );
    assert_eq!(count_versions(), initial_calls);

    // When the hermes binary on disk actually changes, sunday status detects
    // the new metadata, queries live --version once, refreshes the record,
    // and then avoids spawning on subsequent polls.
    let bin = env.home.join(".local/bin/hermes");
    let mut script = fs::read_to_string(&bin).unwrap();
    script.push_str("\n# upgraded\n");
    fs::write(&bin, script).unwrap();

    let after = env.json(&["sunday", "status", "--json"]);
    assert_eq!(after["version"], "0.22.0");
    assert_eq!(count_versions(), initial_calls + 1);
    assert!(
        fs::read_to_string(env.data.join("state/hermes.profile.toml"))
            .unwrap()
            .contains("version = \"0.22.0\"")
    );
    assert_eq!(
        env.json(&["sunday", "status", "--json"])["version"],
        "0.22.0"
    );
    assert_eq!(count_versions(), initial_calls + 1);
}
