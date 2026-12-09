//! The broker: every capture and handoff asks it first. It keeps the user's
//! grants, keyed by client × source app × destination × type and allowed once
//! or always, and the never-capture list. The engine enforces what it says;
//! an agent's instructions never decide.
//!
//! ```text
//! <data>/broker/grants.toml  what the user allowed
//! <data>/broker/never.toml   the user's additions to the never-capture list
//! ```

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::paths::Paths;
use crate::state;

/// The built-in never-capture list.
const BUILT_IN: &str = include_str!("never_capture.toml");

static BUILT_IN_RULES: OnceLock<Vec<Rule>> = OnceLock::new();
static BUILT_IN_COMPILED: OnceLock<Vec<CompiledRule>> = OnceLock::new();
static USER_RULES_CACHE: Mutex<Option<BTreeMap<PathBuf, CachedUserRules>>> = Mutex::new(None);

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    ino: u64,
}

#[derive(Clone)]
struct CachedUserRules {
    stamp: Option<FileStamp>,
    rules: Arc<Vec<Rule>>,
}

struct CompiledRule {
    name: String,
    apps: Vec<String>,
    titles: Vec<String>,
}

/// The type family of screenshots and images.
pub const IMAGES: &str = "image/*";
/// The type family of window text read through accessibility or an app tab.
pub const TEXT: &str = "text/*";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    /// For the next capture only.
    Once,
    Always,
}

impl Scope {
    pub fn parse(text: &str) -> Option<Scope> {
        match text {
            "once" => Some(Scope::Once),
            "always" => Some(Scope::Always),
            _ => None,
        }
    }
}

/// One thing the user allowed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    /// Who may ask, e.g. `sunday`.
    pub client: String,
    /// The source app's key (see `focus::Window::key`), or `openagora:<id>`
    /// for an app in an OpenAgora tab.
    pub source: String,
    /// The source app's name, for people.
    pub source_name: String,
    /// Who receives what is captured, e.g. `sunday`.
    pub destination: String,
    /// A type family, e.g. `image/*`.
    #[serde(rename = "type")]
    pub family: String,
    pub scope: Scope,
    pub granted_at: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Grants {
    #[serde(default, rename = "grant")]
    grants: Vec<Grant>,
}

/// A never-capture rule: an app, or words in window titles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rule {
    pub name: String,
    /// App names or keys.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub apps: Vec<String>,
    /// Words in a window title.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub titles: Vec<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Rules {
    #[serde(default, rename = "rule")]
    rules: Vec<Rule>,
}

/// What OpenAgora knows about the app something would be captured from.
#[derive(Debug, Clone, Copy)]
pub struct Source<'a> {
    pub app: &'a str,
    pub key: &'a str,
    pub title: Option<&'a str>,
    pub exe: Option<&'a str>,
}

fn grants_file(paths: &Paths) -> PathBuf {
    paths.root.join("broker").join("grants.toml")
}

fn never_file(paths: &Paths) -> PathBuf {
    paths.root.join("broker").join("never.toml")
}

/// "1Password 7" and "1password" are the same app.
fn normalize(name: &str) -> String {
    let lower = name.trim().to_lowercase();
    match lower.rsplit_once(' ') {
        Some((head, tail))
            if !head.is_empty() && !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) =>
        {
            head.trim_end().to_string()
        }
        _ => lower,
    }
}

struct NormalizedSource {
    app: String,
    key: String,
    exe: Option<String>,
    title: Option<String>,
}

impl NormalizedSource {
    fn from_source(source: &Source) -> Self {
        Self {
            app: normalize(source.app),
            key: source.key.trim().to_lowercase(),
            exe: source
                .exe
                .and_then(|e| e.rsplit(['/', '\\']).next())
                .map(str::to_lowercase),
            title: source.title.map(str::to_lowercase),
        }
    }
}

impl CompiledRule {
    fn from_rule(rule: &Rule) -> Self {
        Self {
            name: rule.name.clone(),
            apps: rule
                .apps
                .iter()
                .map(|a| normalize(a))
                .filter(|a| !a.is_empty())
                .collect(),
            titles: rule
                .titles
                .iter()
                .map(|w| w.trim().to_lowercase())
                .filter(|w| !w.is_empty())
                .collect(),
        }
    }

    fn matches_normalized(&self, source: &NormalizedSource) -> bool {
        let tab_id = source.key.strip_prefix("openagora:");
        let by_app = self.apps.iter().any(|a| {
            a == &source.app
                || a == &source.key
                || tab_id == Some(a.as_str())
                || a.strip_prefix("openagora:") == Some(source.key.as_str())
                || source.exe.as_deref() == Some(a.as_str())
        });
        let by_title = source
            .title
            .as_deref()
            .is_some_and(|title| self.titles.iter().any(|w| title.contains(w)));
        by_app || by_title
    }
}

impl Rule {
    pub fn matches(&self, source: &Source) -> bool {
        self.matches_normalized(&NormalizedSource::from_source(source))
    }

    fn matches_normalized(&self, source: &NormalizedSource) -> bool {
        let tab_id = source.key.strip_prefix("openagora:");
        let by_app = self.apps.iter().map(|a| normalize(a)).any(|a| {
            !a.is_empty()
                && (a == source.app
                    || a == source.key
                    || tab_id == Some(a.as_str())
                    || a.strip_prefix("openagora:") == Some(source.key.as_str())
                    || source.exe.as_deref() == Some(a.as_str()))
        });
        let by_title = source.title.as_deref().is_some_and(|title| {
            self.titles
                .iter()
                .map(|w| w.trim().to_lowercase())
                .any(|w| !w.is_empty() && title.contains(&w))
        });
        by_app || by_title
    }
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        meta.ino()
    };
    Some(FileStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
        #[cfg(unix)]
        ino,
    })
}

fn cached_user_rules(paths: &Paths) -> Result<Arc<Vec<Rule>>> {
    let file = never_file(paths);
    let stamp = file_stamp(&file);
    {
        let cache = USER_RULES_CACHE.lock().unwrap();
        if let Some(map) = cache.as_ref()
            && let Some(entry) = map.get(&file)
            && entry.stamp == stamp
        {
            return Ok(Arc::clone(&entry.rules));
        }
    }
    let rules = Arc::new(state::read::<Rules>(&file)?.unwrap_or_default().rules);
    let stamp_after = file_stamp(&file);
    let mut cache = USER_RULES_CACHE.lock().unwrap();
    let map = cache.get_or_insert_with(BTreeMap::new);
    if stamp_after == stamp {
        map.insert(
            file,
            CachedUserRules {
                stamp: stamp_after,
                rules: Arc::clone(&rules),
            },
        );
    }
    Ok(rules)
}

fn update_user_rules_cache(file: PathBuf, rules: &[Rule]) {
    let stamp = file_stamp(&file);
    let mut cache = USER_RULES_CACHE.lock().unwrap();
    let map = cache.get_or_insert_with(BTreeMap::new);
    map.insert(
        file,
        CachedUserRules {
            stamp,
            rules: Arc::new(rules.to_vec()),
        },
    );
}

pub fn built_in_rules() -> &'static [Rule] {
    BUILT_IN_RULES.get_or_init(|| {
        toml::from_str::<Rules>(BUILT_IN)
            .expect("the built-in never-capture list is valid TOML")
            .rules
    })
}

fn built_in_compiled() -> &'static [CompiledRule] {
    BUILT_IN_COMPILED.get_or_init(|| {
        built_in_rules()
            .iter()
            .map(CompiledRule::from_rule)
            .collect()
    })
}

pub fn built_in() -> Vec<Rule> {
    built_in_rules().to_vec()
}

pub fn user_rules(paths: &Paths) -> Result<Vec<Rule>> {
    Ok((*cached_user_rules(paths)?).clone())
}

/// The never-capture rule that covers this source, if any.
pub fn never(paths: &Paths, source: &Source) -> Result<Option<String>> {
    let norm = NormalizedSource::from_source(source);
    if let Some(rule) = built_in_compiled()
        .iter()
        .find(|r| r.matches_normalized(&norm))
    {
        return Ok(Some(rule.name.clone()));
    }
    let user = cached_user_rules(paths)?;
    Ok(user
        .iter()
        .find(|r| r.matches_normalized(&norm))
        .map(|r| r.name.clone()))
}

/// Adds the user's own rule. A rule with the same name is replaced.
pub fn add_rule(paths: &Paths, rule: Rule) -> Result<()> {
    if rule.name.trim().is_empty() {
        bail!("a never-capture rule needs a name");
    }
    if rule
        .apps
        .iter()
        .chain(&rule.titles)
        .all(|v| v.trim().is_empty())
    {
        bail!("a never-capture rule needs an app or words in a window title");
    }
    let file = never_file(paths);
    let _guard = state::lock(&file.with_extension("toml.lock"))?;
    let mut rules = state::read::<Rules>(&file)?.unwrap_or_default();
    rules.rules.retain(|r| r.name != rule.name);
    rules.rules.push(rule);
    state::write(&file, &rules)?;
    update_user_rules_cache(file, &rules.rules);
    Ok(())
}

/// Removes one of the user's own rules. Built-in rules can't be removed.
pub fn remove_rule(paths: &Paths, name: &str) -> Result<bool> {
    let file = never_file(paths);
    let _guard = state::lock(&file.with_extension("toml.lock"))?;
    let mut rules = state::read::<Rules>(&file)?.unwrap_or_default();
    let before = rules.rules.len();
    rules.rules.retain(|r| r.name != name);
    if rules.rules.len() == before {
        if built_in_rules().iter().any(|r| r.name == name) {
            bail!("{name:?} is on OpenAgora's built-in never-capture list, which can't be changed");
        }
        return Ok(false);
    }
    state::write(&file, &rules)?;
    update_user_rules_cache(file, &rules.rules);
    Ok(true)
}

pub fn grants(paths: &Paths) -> Result<Vec<Grant>> {
    Ok(state::read::<Grants>(&grants_file(paths))?
        .unwrap_or_default()
        .grants)
}

/// Every type family: a grant for all of an app's content.
pub const ANY: &str = "*/*";

fn same_key(g: &Grant, client: &str, source: &str, destination: &str, family: &str) -> bool {
    g.client == client && g.source == source && g.destination == destination && g.family == family
}

/// Whether a grant covers `family`: the same family, or every family.
fn covers(g: &Grant, client: &str, source: &str, destination: &str, family: &str) -> bool {
    g.client == client
        && g.source == source
        && g.destination == destination
        && (g.family == family || g.family == ANY)
}

/// Whether the user allowed this, and how. "Always" wins over "once".
pub fn allowed(
    paths: &Paths,
    client: &str,
    source: &str,
    destination: &str,
    family: &str,
) -> Result<Option<Scope>> {
    let grants = grants(paths)?;
    let mut scopes = grants
        .iter()
        .filter(|g| covers(g, client, source, destination, family))
        .map(|g| g.scope);
    let first = scopes.next();
    Ok(match first {
        Some(Scope::Always) => Some(Scope::Always),
        Some(Scope::Once) if scopes.any(|s| s == Scope::Always) => Some(Scope::Always),
        other => other,
    })
}

/// Records a grant, replacing one with the same key and scope.
pub fn grant(paths: &Paths, grant: Grant) -> Result<()> {
    let _guard = state::lock(&grants_file(paths).with_extension("toml.lock"))?;
    let mut grants = state::read::<Grants>(&grants_file(paths))?.unwrap_or_default();
    grants.grants.retain(|g| {
        !(same_key(
            g,
            &grant.client,
            &grant.source,
            &grant.destination,
            &grant.family,
        ) && g.scope == grant.scope)
    });
    grants.grants.push(grant);
    state::write(&grants_file(paths), &grants)
}

/// Uses up matching "once" grants and returns the consumed grants so a failed
/// operation can restore the exact scope/family.
pub fn take_once(
    paths: &Paths,
    client: &str,
    source: &str,
    destination: &str,
    family: &str,
) -> Result<Vec<Grant>> {
    let _guard = state::lock(&grants_file(paths).with_extension("toml.lock"))?;
    let mut grants = state::read::<Grants>(&grants_file(paths))?.unwrap_or_default();
    let mut taken = Vec::new();
    grants.grants.retain(|g| {
        if covers(g, client, source, destination, family) && g.scope == Scope::Once {
            taken.push(g.clone());
            false
        } else {
            true
        }
    });
    if !taken.is_empty() {
        state::write(&grants_file(paths), &grants)?;
    }
    Ok(taken)
}

/// Uses up a "once" grant. True when there was one to use: of two captures
/// racing for the same grant, only one gets it.
pub fn use_once(
    paths: &Paths,
    client: &str,
    source: &str,
    destination: &str,
    family: &str,
) -> Result<bool> {
    Ok(!take_once(paths, client, source, destination, family)?.is_empty())
}

/// Takes back everything allowed for an app (by key or name). Returns how
/// many grants went.
pub fn revoke(paths: &Paths, app: &str) -> Result<usize> {
    revoke_where(paths, app, None, None)
}

/// Takes back what was allowed for an app (by key or name), only for
/// `client` and only towards `destination` when given.
pub fn revoke_where(
    paths: &Paths,
    app: &str,
    client: Option<&str>,
    destination: Option<&str>,
) -> Result<usize> {
    let _guard = state::lock(&grants_file(paths).with_extension("toml.lock"))?;
    let mut grants = state::read::<Grants>(&grants_file(paths))?.unwrap_or_default();
    let before = grants.grants.len();
    let wanted = normalize(app);
    grants.grants.retain(|g| {
        let same_app = g.source == app || normalize(&g.source_name) == wanted;
        let same_client = client.is_none_or(|c| g.client == c);
        let same_destination = destination.is_none_or(|d| g.destination == d);
        !(same_app && same_client && same_destination)
    });
    let removed = before - grants.grants.len();
    if removed > 0 {
        state::write(&grants_file(paths), &grants)?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source<'a>(app: &'a str, key: &'a str, title: Option<&'a str>) -> Source<'a> {
        Source {
            app,
            key,
            title,
            exe: None,
        }
    }

    fn paths() -> (tempfile::TempDir, Paths) {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths {
            root: dir.path().to_path_buf(),
        };
        (dir, paths)
    }

    #[test]
    fn never_captures_password_managers_and_private_windows() {
        let (_dir, paths) = paths();
        let never = |s: Source| never(&paths, &s).unwrap();
        assert_eq!(
            never(source("1Password 7", "com.agilebits.onepassword7", None)).as_deref(),
            Some("1Password")
        );
        assert_eq!(
            never(source("1password", "1password.exe", None)).as_deref(),
            Some("1Password")
        );
        assert_eq!(
            never(source("Bitwarden", "com.bitwarden.desktop", Some("Vault"))).as_deref(),
            Some("Bitwarden")
        );
        assert_eq!(
            never(Source {
                app: "KeePassXC",
                key: "x",
                title: None,
                exe: Some(r"C:\Apps\KeePassXC\keepassxc.exe"),
            })
            .as_deref(),
            Some("KeePassXC")
        );
        assert_eq!(
            never(source(
                "Google Chrome",
                "chrome.exe",
                Some("New Tab - Google Chrome (Incognito)")
            ))
            .as_deref(),
            Some("Private browser windows")
        );
        assert_eq!(
            never(source(
                "Firefox",
                "firefox",
                Some("Mozilla Firefox Private Browsing")
            ))
            .as_deref(),
            Some("Private browser windows")
        );
        assert_eq!(
            never(source(
                "Microsoft Edge",
                "msedge.exe",
                Some("Bing - [InPrivate]")
            ))
            .as_deref(),
            Some("Private browser windows")
        );
        // An ordinary browser window, and a title that only mentions passwords.
        assert_eq!(
            never(source(
                "Google Chrome",
                "com.google.Chrome",
                Some("GitHub - Google Chrome")
            )),
            None
        );
        assert_eq!(
            never(source("Notes", "com.apple.Notes", Some("Password ideas"))),
            None
        );
        // An unknown title can't be checked for private windows.
        assert_eq!(never(source("Firefox", "firefox", None)), None);
    }

    #[test]
    fn users_extend_the_never_list() {
        let (_dir, paths) = paths();
        let banking = source("Firefox", "firefox", Some("My Bank — Mozilla Firefox"));
        assert_eq!(never(&paths, &banking).unwrap(), None);
        add_rule(
            &paths,
            Rule {
                name: "Bank".into(),
                apps: vec![],
                titles: vec!["my bank".into()],
            },
        )
        .unwrap();
        add_rule(
            &paths,
            Rule {
                name: "Signal".into(),
                apps: vec!["Signal".into()],
                titles: vec![],
            },
        )
        .unwrap();
        assert_eq!(never(&paths, &banking).unwrap().as_deref(), Some("Bank"));
        assert_eq!(
            never(
                &paths,
                &source("Signal", "org.whispersystems.signal-desktop", None)
            )
            .unwrap()
            .as_deref(),
            Some("Signal")
        );
        assert!(remove_rule(&paths, "Bank").unwrap());
        assert!(!remove_rule(&paths, "Bank").unwrap());
        assert!(remove_rule(&paths, "1Password").is_err());
        assert_eq!(never(&paths, &banking).unwrap(), None);
        assert!(
            add_rule(
                &paths,
                Rule {
                    name: "Empty".into(),
                    apps: vec![" ".into()],
                    titles: vec![]
                }
            )
            .is_err()
        );
    }

    #[test]
    fn grants_once_and_always() {
        let (_dir, paths) = paths();
        let grant_for = |source: &str, scope| Grant {
            client: "sunday".into(),
            source: source.into(),
            source_name: "Firefox".into(),
            destination: "sunday".into(),
            family: IMAGES.into(),
            scope,
            granted_at: 1,
        };
        let allowed = |source: &str| allowed(&paths, "sunday", source, "sunday", IMAGES).unwrap();
        assert_eq!(allowed("firefox"), None);
        grant(&paths, grant_for("firefox", Scope::Once)).unwrap();
        assert_eq!(allowed("firefox"), Some(Scope::Once));
        // Another client, destination or type isn't covered.
        assert_eq!(
            super::allowed(&paths, "codex", "firefox", "sunday", IMAGES).unwrap(),
            None
        );
        assert_eq!(
            super::allowed(&paths, "sunday", "firefox", "codex", IMAGES).unwrap(),
            None
        );
        assert_eq!(
            super::allowed(&paths, "sunday", "firefox", "sunday", "text/*").unwrap(),
            None
        );
        assert!(use_once(&paths, "sunday", "firefox", "sunday", IMAGES).unwrap());
        assert!(!use_once(&paths, "sunday", "firefox", "sunday", IMAGES).unwrap());
        assert_eq!(allowed("firefox"), None);
        grant(&paths, grant_for("firefox", Scope::Always)).unwrap();
        grant(&paths, grant_for("firefox", Scope::Always)).unwrap();
        assert_eq!(grants(&paths).unwrap().len(), 1);
        assert!(!use_once(&paths, "sunday", "firefox", "sunday", IMAGES).unwrap());
        assert_eq!(allowed("firefox"), Some(Scope::Always));
        assert_eq!(revoke(&paths, "Firefox").unwrap(), 1);
        assert_eq!(allowed("firefox"), None);
    }

    #[test]
    fn tab_never_rules_match_id_and_openagora_key_interchangeably() {
        let rule_by_id = Rule {
            name: "Notes".into(),
            apps: vec!["notes".into()],
            titles: vec![],
        };
        assert!(rule_by_id.matches(&source("Web notes", "openagora:notes", None)));
        assert!(rule_by_id.matches(&source("Web notes", "notes", None)));

        let rule_by_key = Rule {
            name: "Notes".into(),
            apps: vec!["openagora:notes".into()],
            titles: vec![],
        };
        assert!(rule_by_key.matches(&source("Web notes", "openagora:notes", None)));
        assert!(rule_by_key.matches(&source("Web notes", "notes", None)));
    }
}
