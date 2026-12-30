//! The idempotent provisioning pipeline behind the "Setting up" screen.
//!
//! Given an authenticated backend + the user's chosen password, this creates
//! (or finds — every step checks before creating, so re-runs never duplicate)
//! the database, key-value namespace, vector index, uploads the dashboard
//! assets and Worker, wires the schedule and web address, and smoke-tests the
//! result. Progress is reported through a callback as coarse, user-friendly
//! steps; raw error detail stays internal.

use super::discover;
use super::types::{CfApiError, VectorizeConfig};
use crate::worker_bundle::WorkerManifest;
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const KV_TITLE: &str = "second-brain-oauth";
const HEALTH_ATTEMPTS: u32 = 12;
const HEALTH_WAIT: Duration = Duration::from_secs(8);
const SUBDOMAIN_ATTEMPTS: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Step {
    /// Account + workers.dev address — "Creating your private space"
    Space,
    /// D1 + KV — "Building your memory store"
    Memory,
    /// Vectorize — "Turning on smart recall"
    Recall,
    /// Assets + Worker + schedule + smoke tests — "Finishing up"
    Finish,
    // The three below belong to a password change (#235) and to nothing else.
    // A rotation is not a shortened setup: it writes one secret and then waits,
    // and the wait is the part the user is being asked to sit through — up to
    // `HEALTH_ATTEMPTS × HEALTH_WAIT`, on a screen that says "Leave this window
    // open". Reusing `Finish` for all of it was tried and is wrong twice over:
    // the rotation screen's checklist is keyed by these ids, so every row would
    // stay a static bullet for the whole run, and "Finishing up" describes the
    // last stage of a deploy rather than the two distinct things that can fail
    // here — the write going out, and the brain accepting what was written.
    /// The secret PUT — "Sending the change to your Second Brain"
    Secret,
    /// Polling `/health` with the new password — "Waiting for it to take effect"
    Confirm,
    /// The local stores — "Updating this computer".
    ///
    /// Emitted by `commands::rotate_password` around `rotate::persist`, never
    /// from here: nothing local may be written until [`rotate_secret`] has
    /// returned, so the step does not exist inside it.
    Local,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StepStatus {
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct StepEvent {
    pub step: Step,
    pub status: StepStatus,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionOutcome {
    pub worker_url: String,
    pub mcp_url: String,
}

/// The fixed-name resource category that prevents a fresh installation.
///
/// These are deliberately user-facing concepts rather than Cloudflare product
/// names. The webview uses the serialized value to choose recovery copy without
/// learning what D1, KV, Vectorize, or a Worker script is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ResourceKind {
    MemoryStorage,
    SmartSearch,
    WebApp,
}

/// Fixed-name Cloudflare resources created by this installer for one account.
///
/// The caller scopes each value to one Cloudflare account. D1 and KV include
/// the IDs returned by their create calls so a delete-and-recreate under the
/// same name is not mistaken for our object. The same identifiers are written
/// to the setup journal so a retry after restart can reuse them; tokens and
/// passwords are never stored here.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedResources {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    d1: Option<CreatedResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kv: Option<CreatedResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vectorize_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vectorize_created_on: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CreatedResource {
    name: String,
    id: String,
}

impl CreatedResources {
    pub fn is_empty(&self) -> bool {
        self.d1.is_none() && self.kv.is_none() && self.vectorize_name.is_none()
    }

    pub fn record_d1(&mut self, name: &str, id: &str) {
        self.d1 = Some(CreatedResource {
            name: name.to_string(),
            id: id.to_string(),
        });
    }

    pub fn record_kv(&mut self, name: &str, id: &str) {
        self.kv = Some(CreatedResource {
            name: name.to_string(),
            id: id.to_string(),
        });
    }

    pub fn record_vectorize(&mut self, name: &str) {
        self.record_vectorize_at(name, None);
    }

    pub fn record_vectorize_at(&mut self, name: &str, created_on: Option<&str>) {
        self.vectorize_name = Some(name.to_string());
        self.vectorize_created_on = created_on
            .filter(|value| !value.is_empty())
            .map(str::to_string);
    }

    fn owns_d1(&self, name: &str, id: &str) -> bool {
        self.d1
            .as_ref()
            .is_some_and(|created| created.name == name && created.id == id)
    }

    fn owns_kv(&self, name: &str, id: &str) -> bool {
        self.kv
            .as_ref()
            .is_some_and(|created| created.name == name && created.id == id)
    }

    fn owns_vectorize(&self, name: &str, created_on: Option<&str>) -> bool {
        if self.vectorize_name.as_deref() != Some(name) {
            return false;
        }
        match (self.vectorize_created_on.as_deref(), created_on) {
            (Some(recorded), Some(live)) => recorded == live,
            (Some(_), None) => false,
            _ => true,
        }
    }
}

/// The read-only result immediately before a fresh provisioning run mutates an
/// account. Recorded leftovers from this install may be reused. Unrecorded
/// leftovers that still look like Second Brain storage are offered for
/// adoption only after the user confirms. Anything else stays a conflict.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProvisionPreflight {
    Clear,
    ExistingBrain {
        url: String,
    },
    NameConflict {
        kind: ResourceKind,
    },
    /// Storage from an unfinished setup is present and no `second-brain`
    /// Worker is. The caller must obtain explicit confirmation before reusing
    /// it, unless this install already recorded creating those objects.
    UnfinishedSetup,
    /// The leftover database has team members. Finishing setup from here is
    /// refused so team access is left unchanged.
    TeamStorage,
    /// The leftover database holds memories other than the setup test write.
    MemoriesFound,
}

/// What a find-flow scan reports when the Worker is missing but storage remains.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnfinishedSetup {
    pub adoptable: bool,
    pub team: bool,
    pub memories: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum ProvisionError {
    #[error(transparent)]
    Api(#[from] CfApiError),
    #[error("the new Second Brain deployed but isn't answering its health check yet")]
    HealthCheckFailed,
    /// The brain came up and *refused* the password the app sent it — every
    /// health attempt spent on [`CfApiError::WorkerAuthRejected`]. A different
    /// failure from never coming up at all, and it needs a different answer from
    /// the person reading the screen: re-authorising Cloudflare cannot fix it,
    /// and neither can waiting longer.
    #[error("your Second Brain refused the password the app sent it")]
    WorkerAuthRejected,
    #[error("the end-to-end write test failed")]
    CaptureFailed,
    #[error("could not reserve a web address for this space")]
    SubdomainUnavailable,
    /// The stored address is not a workers.dev address, so there is no script
    /// name to deploy to. Distinct from a generic failure because retrying
    /// cannot help.
    #[error("this Second Brain is on its own web address, so the app can't update it")]
    NotAWorkersDevAddress,
}

/// Everything the pipeline needs from the outside world, so tests can drive
/// it with a fake and the UI can run a dry-run backend.
#[allow(async_fn_in_trait)]
pub trait Backend {
    async fn get_account_subdomain(&self) -> Result<Option<String>, CfApiError>;
    async fn register_account_subdomain(&self, name: &str) -> Result<String, CfApiError>;
    async fn list_workers(&self) -> Result<Vec<String>, CfApiError>;
    async fn find_d1(&self, name: &str) -> Result<Option<String>, CfApiError>;
    async fn create_d1(&self, name: &str) -> Result<String, CfApiError>;
    /// Table names in a D1 database. Used to tell Second Brain storage from an
    /// unrelated database that happens to share the installer's name.
    async fn d1_table_names(&self, database_id: &str) -> Result<Vec<String>, CfApiError>;
    /// How many team users and memberships the database holds. Missing tables
    /// count as zero: a failed first setup often never applied the schema.
    async fn d1_user_count(&self, database_id: &str) -> Result<u64, CfApiError>;
    async fn d1_has_real_memories(&self, database_id: &str) -> Result<bool, CfApiError>;
    async fn d1_has_other_user_data(&self, database_id: &str) -> Result<bool, CfApiError>;
    async fn d1_setup_test_vector_allowance(&self, database_id: &str) -> Result<u64, CfApiError>;
    async fn find_kv(&self, title: &str) -> Result<Option<String>, CfApiError>;
    async fn create_kv(&self, title: &str) -> Result<String, CfApiError>;
    async fn kv_get(&self, namespace_id: &str, key: &str) -> Result<Option<String>, CfApiError>;
    async fn kv_list_prefix(
        &self,
        namespace_id: &str,
        prefix: &str,
    ) -> Result<Vec<String>, CfApiError>;
    async fn vectorize_exists(&self, name: &str) -> Result<bool, CfApiError>;
    async fn vectorize_config(&self, name: &str) -> Result<VectorizeConfig, CfApiError>;
    async fn vectorize_created_on(&self, name: &str) -> Result<Option<String>, CfApiError>;
    /// Deletes an index and everything in it. Irreversible, so callers must have
    /// confirmed with the user first — see the embedding migration, which only
    /// reaches this after a rebuild has been verified.
    async fn delete_vectorize(&self, name: &str) -> Result<(), CfApiError>;
    async fn create_vectorize(
        &self,
        name: &str,
        dimensions: u32,
        metric: &str,
    ) -> Result<(), CfApiError>;
    /// Vectors in the index; `None` when Cloudflare reports no count.
    async fn vectorize_vector_count(&self, name: &str) -> Result<Option<u64>, CfApiError>;
    async fn vectorize_metadata_indexes(&self, name: &str) -> Result<Vec<String>, CfApiError>;
    async fn create_vectorize_metadata_index(
        &self,
        name: &str,
        property: &str,
        index_type: &str,
    ) -> Result<(), CfApiError>;
    /// Uploads the embedded dashboard assets; returns the completion JWT.
    async fn upload_assets(&self, script: &str) -> Result<String, CfApiError>;
    /// Uploads the embedded Worker module with the given multipart metadata.
    async fn deploy_worker(
        &self,
        script: &str,
        metadata: &serde_json::Value,
    ) -> Result<(), CfApiError>;
    async fn set_cron(&self, script: &str, crons: &[String]) -> Result<(), CfApiError>;
    async fn enable_script_subdomain(&self, script: &str) -> Result<(), CfApiError>;
    /// Writes one secret on a deployed script without redeploying it. Takes
    /// effect at the edge a little after it returns — see [`rotate_secret`],
    /// which is the only caller that may treat it as done.
    async fn put_secret(&self, script: &str, name: &str, text: &str) -> Result<(), CfApiError>;
    /// The full health contract: live *and* its vector index wired. What a
    /// deploy has to wait for.
    async fn health_ok(&self, worker_url: &str, auth_token: &str) -> Result<bool, CfApiError>;
    /// Does this password open this brain — and nothing else. What a *rotation*
    /// has to wait for; see [`super::api::worker_auth_ok`] for why the two must
    /// not be merged, and [`rotate_secret`] for what merging them costs.
    async fn auth_ok(&self, worker_url: &str, auth_token: &str) -> Result<bool, CfApiError>;
    /// The same `/health` with no credentials: does whatever is listening
    /// demand authentication at all? The control arm that tells a real password
    /// rejection apart from a stale edge node still serving the previous
    /// deployment — see [`super::api::worker_requires_auth`].
    async fn requires_auth(&self, worker_url: &str) -> Result<bool, CfApiError>;
    async fn capture_ok(&self, worker_url: &str, auth_token: &str) -> Result<bool, CfApiError>;
    /// The deployed script's current bindings (for a preserve-everything update).
    async fn get_script_bindings(&self, script: &str)
        -> Result<Vec<serde_json::Value>, CfApiError>;
    async fn sleep(&self, duration: Duration);
}

/// workers.dev subdomains are DNS labels: lowercase alphanumerics + dashes,
/// no leading/trailing dash, ≤ 63 chars (we stay well under).
pub fn slugify_subdomain(name: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = true; // suppress leading dash
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
            last_dash = false;
        } else if !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        "second-brain".to_string()
    } else {
        slug
    }
}

/// Rate limiters need no resource created first, so a fresh deploy and an
/// update declare them the same way.
fn rate_limit_bindings(manifest: &WorkerManifest) -> impl Iterator<Item = serde_json::Value> + '_ {
    manifest.rate_limits.iter().map(|r| {
        serde_json::json!({ "type": "ratelimit", "name": r.name, "namespace_id": r.namespace_id, "simple": r.simple })
    })
}

/// The multipart `metadata` part for the Worker upload — bindings must match
/// the names the Worker reads (see wrangler.jsonc / worker_bundle manifest).
pub fn build_worker_metadata(
    manifest: &WorkerManifest,
    d1_id: &str,
    kv_id: &str,
    auth_token: &str,
    assets_jwt: &str,
) -> serde_json::Value {
    let mut bindings = vec![
        serde_json::json!({ "type": "d1", "name": manifest.d1_binding, "database_id": d1_id }),
        serde_json::json!({ "type": "vectorize", "name": manifest.vectorize_binding, "index_name": manifest.vectorize_name }),
        serde_json::json!({ "type": "kv_namespace", "name": manifest.kv_binding, "namespace_id": kv_id }),
        serde_json::json!({ "type": "ai", "name": manifest.ai_binding }),
        serde_json::json!({ "type": "secret_text", "name": "AUTH_TOKEN", "text": auth_token }),
    ];
    for (name, value) in &manifest.vars {
        bindings.push(serde_json::json!({ "type": "plain_text", "name": name, "text": value }));
    }
    bindings.extend(rate_limit_bindings(manifest));
    serde_json::json!({
        "main_module": "worker.js",
        "compatibility_date": manifest.compatibility_date,
        "compatibility_flags": manifest.compatibility_flags,
        "bindings": bindings,
        "assets": {
            "jwt": assets_jwt,
            "config": {
                "html_handling": "auto-trailing-slash",
                "not_found_handling": "none",
                "run_worker_first": false
            }
        },
        "observability": { "enabled": true }
    })
}

/// Pulls a binding's id/name field out of a deployed script's bindings array
/// (as returned by the settings endpoint), matched by binding type + field.
fn binding_has(bindings: &[serde_json::Value], binding_type: &str, field: &str, expected: &str) -> bool {
    bindings.iter().any(|binding| {
        binding.get("type").and_then(|t| t.as_str()) == Some(binding_type)
            && binding.get(field).and_then(|v| v.as_str()) == Some(expected)
    })
}

pub fn binding_field<'a>(
    bindings: &'a [serde_json::Value],
    binding_type: &str,
    field: &str,
) -> Option<&'a str> {
    bindings
        .iter()
        .find(|b| b.get("type").and_then(|t| t.as_str()) == Some(binding_type))
        .and_then(|b| b.get(field))
        .and_then(|v| v.as_str())
}

/// Update metadata: same bindings as a fresh deploy, but the `AUTH_TOKEN`
/// secret is *preserved* from the previous deployment via `keep_bindings`
/// rather than re-sent (the app never knows the password on an update).
/// Which Vectorize index a deploy should bind, and the shape to create it with
/// if it is missing.
///
/// Carried as a pair because the two must agree: an index's dimensions are fixed
/// at creation and cannot be altered, so a name paired with the wrong size
/// produces an index that rejects every vector written to it. A normal update
/// passes the manifest's values; an embedding migration (#248) passes the new
/// index it is moving to.
#[derive(Debug, Clone, Copy)]
pub struct VectorizeTarget<'a> {
    pub name: &'a str,
    pub dimensions: u32,
    /// Keep whatever index the deployed script is already bound to, when that
    /// index exists. A routine update passes `true`: a brain moved to another
    /// reading by an embedding migration must not be pointed back at the
    /// shipped index by the next "update your brain". A migration passes
    /// `false` — it is the one deploy whose job is to change the binding.
    pub keep_live_index: bool,
}

impl<'a> VectorizeTarget<'a> {
    /// What this build of the app ships with — the right target for every deploy
    /// that is not a migration.
    pub fn shipped(manifest: &'a WorkerManifest) -> Self {
        Self {
            name: &manifest.vectorize_name,
            dimensions: manifest.vectorize_dimensions,
            keep_live_index: true,
        }
    }
}

pub fn build_update_metadata(
    manifest: &WorkerManifest,
    d1_id: &str,
    kv_id: &str,
    assets_jwt: &str,
    vectorize_index: &str,
) -> serde_json::Value {
    let mut bindings = vec![
        serde_json::json!({ "type": "d1", "name": manifest.d1_binding, "database_id": d1_id }),
        serde_json::json!({ "type": "vectorize", "name": manifest.vectorize_binding, "index_name": vectorize_index }),
        serde_json::json!({ "type": "kv_namespace", "name": manifest.kv_binding, "namespace_id": kv_id }),
        serde_json::json!({ "type": "ai", "name": manifest.ai_binding }),
    ];
    for (name, value) in &manifest.vars {
        bindings.push(serde_json::json!({ "type": "plain_text", "name": name, "text": value }));
    }
    bindings.extend(rate_limit_bindings(manifest));
    serde_json::json!({
        "main_module": "worker.js",
        "compatibility_date": manifest.compatibility_date,
        "compatibility_flags": manifest.compatibility_flags,
        "bindings": bindings,
        "keep_bindings": ["secret_text", "secret_key"],
        "assets": {
            "jwt": assets_jwt,
            "config": {
                "html_handling": "auto-trailing-slash",
                "not_found_handling": "none",
                "run_worker_first": false
            }
        },
        "observability": { "enabled": true }
    })
}

/// The vector metadata property recall filters on (src/vectorize/scope.ts).
const WORKSPACE_METADATA_PROPERTY: &str = "workspace_id";

/// Vectorize matches nothing on a filter whose property has no metadata index
/// (#394), and only vectors written after the index exists are filterable. So
/// the index is added only while the Vectorize index is empty; a populated one
/// without it is left for a re-embed, and the Worker queries it unfiltered.
async fn ensure_workspace_metadata_index<B: Backend>(
    backend: &B,
    index: &str,
    known_empty: bool,
) -> Result<(), CfApiError> {
    let existing = backend.vectorize_metadata_indexes(index).await?;
    if existing.iter().any(|p| p == WORKSPACE_METADATA_PROPERTY) {
        return Ok(());
    }
    if !known_empty && backend.vectorize_vector_count(index).await? != Some(0) {
        log::warn!("{index} has vectors but no workspace_id metadata index; it needs a re-embed to filter by workspace");
        return Ok(());
    }
    backend
        .create_vectorize_metadata_index(index, WORKSPACE_METADATA_PROPERTY, "string")
        .await
}

/// Known Second Brain D1 tables, including FTS shadow tables SQLite creates
/// beside `entries_fts`. An empty database is also accepted: the Worker
/// applies this schema on first request, so a setup that died before that
/// leaves no tables at all.
const SECOND_BRAIN_TABLES: &[&str] = &[
    "entries",
    "edges",
    "insight_candidates",
    "workspaces",
    "prompt_capsule_revisions",
    "users",
    "memberships",
    "entry_events",
    "admin_events",
    "maintenance_cursor",
    "oauth_registration_count",
    "projects",
    "push_subscriptions",
    "recall_log",
    "entry_versions",
    "entries_trash",
    "entry_counts",
    "entries_fts",
    "entries_fts_data",
    "entries_fts_idx",
    "entries_fts_docsize",
    "entries_fts_config",
    "entries_fts_vocab",
    "entries_fts_content",
];

fn table_looks_like_second_brain(name: &str) -> bool {
    name.starts_with("sqlite_")
        || name.starts_with("_cf_")
        || SECOND_BRAIN_TABLES.iter().any(|known| *known == name)
}

/// Whether leftover fixed-name storage can be finished into a Second Brain.
///
/// `created` is this install's record, from memory or the setup journal. When
/// every leftover object matches that record, the caller may reuse them
/// without asking again. Unrecorded leftovers are adoptable only when they
/// look like Second Brain storage, are not bound to another Worker, and do
/// not hold team members.
pub async fn inspect_unfinished_setup<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    created: &CreatedResources,
) -> Result<Option<UnfinishedSetup>, CfApiError> {
    match classify_leftovers(backend, manifest, created).await? {
        LeftoverClass::None => Ok(None),
        LeftoverClass::Owned | LeftoverClass::Adoptable => Ok(Some(UnfinishedSetup {
            adoptable: true,
            team: false,
            memories: false,
        })),
        LeftoverClass::Team => Ok(Some(UnfinishedSetup {
            adoptable: false,
            team: true,
            memories: false,
        })),
        LeftoverClass::Memories => Ok(Some(UnfinishedSetup {
            adoptable: false,
            team: false,
            memories: true,
        })),
        LeftoverClass::Blocked { .. } => Ok(Some(UnfinishedSetup {
            adoptable: false,
            team: false,
            memories: false,
        })),
        LeftoverClass::WorkerPresent => Ok(None),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LeftoverClass {
    None,
    Owned,
    Adoptable,
    Team,
    Memories,
    Blocked { kind: ResourceKind },
    WorkerPresent,
}

async fn classify_leftovers<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    created: &CreatedResources,
) -> Result<LeftoverClass, CfApiError> {
    let (scripts, d1, kv, vectorize) = tokio::join!(
        backend.list_workers(),
        backend.find_d1(&manifest.d1_name),
        backend.find_kv(KV_TITLE),
        backend.vectorize_exists(&manifest.vectorize_name),
    );
    let scripts = scripts?;
    let d1 = d1?;
    let kv = kv?;
    let vectorize = vectorize?;

    if scripts.iter().any(|name| name == &manifest.script_name) {
        return Ok(LeftoverClass::WorkerPresent);
    }

    if d1.is_none() && kv.is_none() && !vectorize {
        return Ok(LeftoverClass::None);
    }

    if resources_bound_elsewhere(
        backend,
        manifest,
        &scripts,
        d1.as_deref(),
        kv.as_deref(),
        vectorize,
    )
    .await?
    {
        return Ok(LeftoverClass::Blocked {
            kind: if d1.is_some() || kv.is_some() {
                ResourceKind::MemoryStorage
            } else {
                ResourceKind::SmartSearch
            },
        });
    }

    if let Some(id) = d1.as_deref() {
        let tables = backend.d1_table_names(id).await?;
        if tables
            .iter()
            .any(|name| !table_looks_like_second_brain(name))
        {
            return Ok(LeftoverClass::Blocked {
                kind: ResourceKind::MemoryStorage,
            });
        }
        if leftover_is_team(backend, id, kv.as_deref()).await? {
            return Ok(LeftoverClass::Team);
        }
        if backend.d1_has_real_memories(id).await? || backend.d1_has_other_user_data(id).await? {
            return Ok(LeftoverClass::Memories);
        }
    }
    if kv.is_some() {
        match leftover_kv_config(backend, kv.as_deref()).await? {
            KvConfig::Invalid => {
                return Ok(LeftoverClass::Blocked {
                    kind: ResourceKind::MemoryStorage,
                });
            }
            KvConfig::TeamOn if d1.is_none() => return Ok(LeftoverClass::Team),
            KvConfig::TeamOn | KvConfig::Solo => {}
        }
    }

    if let Some(kv_id) = kv.as_deref() {
        if leftover_kv_has_user_data(backend, kv_id).await? {
            return Ok(LeftoverClass::Memories);
        }
    }

    if vectorize {
        let config = backend.vectorize_config(&manifest.vectorize_name).await?;
        if config.dimensions != manifest.vectorize_dimensions
            || config.metric != manifest.vectorize_metric
        {
            return Ok(LeftoverClass::Blocked {
                kind: ResourceKind::SmartSearch,
            });
        }
        let count = backend
            .vectorize_vector_count(&manifest.vectorize_name)
            .await?
            .ok_or_else(|| CfApiError::Other("vectorize index reported no vector count".into()))?;
        let allowed = match d1.as_deref() {
            Some(id) => backend.d1_setup_test_vector_allowance(id).await?,
            None => 0,
        };
        if count > allowed {
            return Ok(LeftoverClass::Memories);
        }
    }

    let live_created_on = if vectorize {
        backend
            .vectorize_created_on(&manifest.vectorize_name)
            .await?
    } else {
        None
    };
    let owned_d1 = match d1.as_deref() {
        Some(id) => created.owns_d1(&manifest.d1_name, id),
        None => true,
    };
    let owned_kv = match kv.as_deref() {
        Some(id) => created.owns_kv(KV_TITLE, id),
        None => true,
    };
    let owned_vectorize = if vectorize {
        created.owns_vectorize(&manifest.vectorize_name, live_created_on.as_deref())
    } else {
        true
    };
    if owned_d1 && owned_kv && owned_vectorize {
        Ok(LeftoverClass::Owned)
    } else {
        Ok(LeftoverClass::Adoptable)
    }
}

async fn leftover_is_team<B: Backend>(
    backend: &B,
    d1_id: &str,
    kv_id: Option<&str>,
) -> Result<bool, CfApiError> {
    if backend.d1_user_count(d1_id).await? > 1 {
        return Ok(true);
    }
    Ok(matches!(
        leftover_kv_config(backend, kv_id).await?,
        KvConfig::TeamOn
    ))
}

enum KvConfig {
    Solo,
    TeamOn,
    Invalid,
}

async fn leftover_kv_config<B: Backend>(
    backend: &B,
    kv_id: Option<&str>,
) -> Result<KvConfig, CfApiError> {
    let Some(kv_id) = kv_id else {
        return Ok(KvConfig::Solo);
    };
    let Some(raw) = backend.kv_get(kv_id, "config:overrides").await? else {
        return Ok(KvConfig::Solo);
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Ok(KvConfig::Invalid);
    };
    if !value.is_object() {
        return Ok(KvConfig::Invalid);
    }
    if value.get("TEAM_MODE").and_then(|v| v.as_str()) == Some("on") {
        Ok(KvConfig::TeamOn)
    } else {
        Ok(KvConfig::Solo)
    }
}

async fn leftover_kv_has_user_data<B: Backend>(
    backend: &B,
    kv_id: &str,
) -> Result<bool, CfApiError> {
    for prefix in ["integrations:", "grant:", "token:", "prompt-capsule:"] {
        if !backend.kv_list_prefix(kv_id, prefix).await?.is_empty() {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn resources_bound_elsewhere<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    scripts: &[String],
    d1_id: Option<&str>,
    kv_id: Option<&str>,
    vectorize: bool,
) -> Result<bool, CfApiError> {
    for script in scripts {
        if script == &manifest.script_name {
            continue;
        }
        let bindings = match backend.get_script_bindings(script).await {
            Ok(bindings) => bindings,
            Err(CfApiError::Unauthorized) => return Err(CfApiError::Unauthorized),
            Err(CfApiError::Network(error)) => return Err(CfApiError::Network(error)),
            Err(error) => {
                log::warn!("could not read bindings for Worker {script}: {error}");
                return Ok(true);
            }
        };
        if d1_id.is_some_and(|id| binding_has(&bindings, "d1", "database_id", id)) {
            return Ok(true);
        }
        if kv_id.is_some_and(|id| binding_has(&bindings, "kv_namespace", "namespace_id", id)) {
            return Ok(true);
        }
        if vectorize && binding_has(&bindings, "vectorize", "index_name", &manifest.vectorize_name) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Records the live leftover identifiers so a later retry treats them as owned.
pub async fn record_live_resources<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    created: &mut CreatedResources,
) -> Result<(), CfApiError> {
    if let Some(id) = backend.find_d1(&manifest.d1_name).await? {
        created.record_d1(&manifest.d1_name, &id);
    }
    if let Some(id) = backend.find_kv(KV_TITLE).await? {
        created.record_kv(KV_TITLE, &id);
    }
    if backend.vectorize_exists(&manifest.vectorize_name).await? {
        let created_on = backend
            .vectorize_created_on(&manifest.vectorize_name)
            .await?;
        created.record_vectorize_at(&manifest.vectorize_name, created_on.as_deref());
    }
    Ok(())
}

/// Refuses to provision over any object using one of this installer's fixed
/// names unless the conventional script's control-plane bindings prove that it
/// is already a Second Brain.
///
/// All fixed-name reads happen before a decision is returned. Residue recorded
/// by this install for this account may be reused. Unrecorded leftovers that
/// still look like an unfinished Second Brain are reported separately so the
/// caller can ask the user before adopting them.
pub async fn preflight_account<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    brain_index_names: &[String],
    created: &CreatedResources,
) -> Result<ProvisionPreflight, CfApiError> {
    let (subdomain, scripts, d1, kv, vectorize) = tokio::join!(
        backend.get_account_subdomain(),
        backend.list_workers(),
        backend.find_d1(&manifest.d1_name),
        backend.find_kv(KV_TITLE),
        backend.vectorize_exists(&manifest.vectorize_name),
    );
    let subdomain = subdomain?;
    let scripts = scripts?;
    let _ = d1?;
    let _ = kv?;
    let _ = vectorize?;

    let script_exists = scripts.iter().any(|name| name == &manifest.script_name);
    let script_bindings = if script_exists {
        match backend.get_script_bindings(&manifest.script_name).await {
            Ok(bindings) => Some(bindings),
            Err(CfApiError::Unauthorized) => return Err(CfApiError::Unauthorized),
            Err(CfApiError::Network(error)) => return Err(CfApiError::Network(error)),
            Err(error) => {
                log::warn!(
                    "could not prove ownership of fixed-name Worker {}: {error}",
                    manifest.script_name
                );
                return Ok(ProvisionPreflight::NameConflict {
                    kind: ResourceKind::WebApp,
                });
            }
        }
    } else {
        None
    };

    if script_bindings
        .as_deref()
        .is_some_and(|bindings| discover::bindings_look_like_a_brain(bindings, brain_index_names))
    {
        if let Some(subdomain) = subdomain.filter(|name| discover::is_safe_dns_label(name)) {
            return Ok(ProvisionPreflight::ExistingBrain {
                url: discover::workers_dev_url(&manifest.script_name, &subdomain),
            });
        }

        // The bindings prove what the script is, but without a safe workers.dev
        // hostname the installer cannot offer a trustworthy address to connect.
        return Ok(ProvisionPreflight::NameConflict {
            kind: ResourceKind::WebApp,
        });
    }

    // A script name alone is explicitly not ownership. Put it first because a
    // subsequent deploy would overwrite executable code, bindings, and secrets.
    if script_exists {
        return Ok(ProvisionPreflight::NameConflict {
            kind: ResourceKind::WebApp,
        });
    }
    match classify_leftovers(backend, manifest, created).await? {
        LeftoverClass::None | LeftoverClass::Owned => Ok(ProvisionPreflight::Clear),
        LeftoverClass::Adoptable => Ok(ProvisionPreflight::UnfinishedSetup),
        LeftoverClass::Team => Ok(ProvisionPreflight::TeamStorage),
        LeftoverClass::Memories => Ok(ProvisionPreflight::MemoriesFound),
        LeftoverClass::Blocked { kind } => Ok(ProvisionPreflight::NameConflict { kind }),
        LeftoverClass::WorkerPresent => Ok(ProvisionPreflight::NameConflict {
            kind: ResourceKind::WebApp,
        }),
    }
}

async fn ensure_account_subdomain<B: Backend>(
    backend: &B,
    account_name: &str,
) -> Result<String, ProvisionError> {
    if let Some(existing) = backend.get_account_subdomain().await? {
        return Ok(existing);
    }
    let base = slugify_subdomain(account_name);
    for attempt in 0..SUBDOMAIN_ATTEMPTS {
        let candidate = if attempt == 0 {
            base.clone()
        } else {
            let mut suffix = [0u8; 2];
            rand::Rng::fill_bytes(&mut rand::rng(), &mut suffix);
            format!("{base}-{:02}{:02}", suffix[0] % 100, suffix[1] % 100)
        };
        match backend.register_account_subdomain(&candidate).await {
            Ok(registered) => return Ok(registered),
            // Taken / rejected names come back as API errors — try another.
            Err(CfApiError::Api { .. }) | Err(CfApiError::Http { .. }) => continue,
            Err(other) => return Err(other.into()),
        }
    }
    Err(ProvisionError::SubdomainUnavailable)
}

pub async fn provision<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    account_name: &str,
    auth_token: &str,
    progress: impl Fn(StepEvent),
) -> Result<ProvisionOutcome, ProvisionError> {
    let mut created = CreatedResources::default();
    provision_recording(
        backend,
        manifest,
        account_name,
        auth_token,
        &mut created,
        progress,
        |_| {},
    )
    .await
}

/// Runs provisioning while retaining every successful fixed-name create even
/// when a later step fails. The caller owns the record so it survives the error
/// return and can be supplied to the next preflight, including after a restart
/// once the caller has persisted it.
pub async fn provision_recording<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    account_name: &str,
    auth_token: &str,
    created: &mut CreatedResources,
    progress: impl Fn(StepEvent),
    mut on_record: impl FnMut(&CreatedResources),
) -> Result<ProvisionOutcome, ProvisionError> {
    let emit = |step: Step, status: StepStatus| progress(StepEvent { step, status });
    let script = manifest.script_name.as_str();

    // Wraps a step body so failures mark the step as errored exactly once.
    macro_rules! step {
        ($step:expr, $body:expr) => {{
            emit($step, StepStatus::Running);
            match $body.await {
                Ok(value) => {
                    emit($step, StepStatus::Done);
                    value
                }
                Err(e) => {
                    emit($step, StepStatus::Error);
                    return Err(e);
                }
            }
        }};
    }

    // 1. Space — make sure the account has a workers.dev address.
    let subdomain = step!(Step::Space, ensure_account_subdomain(backend, account_name));

    // 2. Memory — database + key-value namespace (find-before-create).
    let (d1_id, kv_id) = step!(Step::Memory, async {
        let d1_id = match backend.find_d1(&manifest.d1_name).await? {
            Some(id) => id,
            None => {
                let id = backend.create_d1(&manifest.d1_name).await?;
                created.record_d1(&manifest.d1_name, &id);
                id
            }
        };
        let kv_id = match backend.find_kv(KV_TITLE).await? {
            Some(id) => id,
            None => {
                let id = backend.create_kv(KV_TITLE).await?;
                created.record_kv(KV_TITLE, &id);
                id
            }
        };
        Ok::<_, ProvisionError>((d1_id, kv_id))
    });
    on_record(created);

    // 3. Recall — vector index.
    step!(Step::Recall, async {
        let created_now = !backend.vectorize_exists(&manifest.vectorize_name).await?;
        if created_now {
            backend
                .create_vectorize(
                    &manifest.vectorize_name,
                    manifest.vectorize_dimensions,
                    &manifest.vectorize_metric,
                )
                .await?;
            let created_on = backend
                .vectorize_created_on(&manifest.vectorize_name)
                .await?;
            created.record_vectorize_at(&manifest.vectorize_name, created_on.as_deref());
        }
        ensure_workspace_metadata_index(backend, &manifest.vectorize_name, created_now).await?;
        Ok::<_, ProvisionError>(())
    });
    on_record(created);

    // 4. Finish — assets, Worker, schedule, address, smoke tests.
    let worker_url = format!("https://{script}.{subdomain}.workers.dev");
    step!(Step::Finish, async {
        let assets_jwt = backend.upload_assets(script).await?;
        let metadata = build_worker_metadata(manifest, &d1_id, &kv_id, auth_token, &assets_jwt);
        backend.deploy_worker(script, &metadata).await?;
        backend.set_cron(script, &manifest.cron).await?;
        backend.enable_script_subdomain(script).await?;

        // Fresh workers.dev hostnames can take a little while to resolve — and,
        // less obviously, so can the deploy itself: edge nodes keep serving the
        // previous version, holding the previous secret, until the new upload
        // reaches them. Both look like this poll failing, and only the second
        // one looks like a 401.
        //
        // A refusal here used to be terminal (#315): the brain refusing the very
        // password this deploy carried aborted setup on the spot — and one layer
        // up was reported as "your Cloudflare sign-in expired", which sent the
        // user re-authorising a session that was never the problem. But a
        // refusal inside this window is *expected*, exactly as it is during a
        // rotation's wait (see `rotate_secret` below), so it rides the same
        // ladder. What the last attempt saw decides how the exhaustion is
        // reported: a brain that refused every probe is a different problem
        // from one that never answered at all.
        let mut healthy = false;
        let mut refused_last = false;
        for attempt in 0..HEALTH_ATTEMPTS {
            match backend.health_ok(&worker_url, auth_token).await {
                Ok(true) => {
                    healthy = true;
                    break;
                }
                Ok(false) => refused_last = false,
                Err(CfApiError::WorkerAuthRejected) => refused_last = true,
                Err(_) => refused_last = false, // network/DNS not ready yet — keep waiting
            }
            if attempt + 1 < HEALTH_ATTEMPTS {
                backend.sleep(HEALTH_WAIT).await;
            }
        }
        if !healthy {
            if refused_last {
                // The refused ladder cannot tell its two causes apart on its
                // own, so ask the one question that can: would this address
                // have refused *anyone*? A live brain demanding auth means the
                // password really was rejected; anything else means the version
                // answering was not the deployment just uploaded.
                match backend.requires_auth(&worker_url).await {
                    Ok(true) => log::info!(
                        "setup: the deployed brain is live and rejected the password it was \
                         deployed with"
                    ),
                    Ok(false) => log::info!(
                        "setup: an unauthenticated /health was not refused — the version \
                         answering may predate the deployment just uploaded"
                    ),
                    Err(e) => log::debug!("setup: control probe could not run: {e}"),
                }
                return Err(ProvisionError::WorkerAuthRejected);
            }
            return Err(ProvisionError::HealthCheckFailed);
        }
        // One real write, once, per Appendix A — duplicates on re-run pass. The
        // write rides the same propagation window the poll just rode out: an
        // edge node that answered `/health` with the previous secret can serve
        // `/capture` too. Its refusal gets the same patience; everything else
        // stays what it always was.
        let mut captured = false;
        for attempt in 0..HEALTH_ATTEMPTS {
            match backend.capture_ok(&worker_url, auth_token).await {
                // A definite no is a real failure — retrying would only repeat
                // it.
                Ok(false) => return Err(ProvisionError::CaptureFailed),
                Ok(true) => {
                    captured = true;
                    break;
                }
                Err(CfApiError::WorkerAuthRejected) => {}
                Err(e) => return Err(e.into()),
            }
            if attempt + 1 < HEALTH_ATTEMPTS {
                backend.sleep(HEALTH_WAIT).await;
            }
        }
        if !captured {
            // The loop only ever runs to exhaustion on refusals — every other
            // outcome returns from inside it.
            return Err(ProvisionError::WorkerAuthRejected);
        }
        Ok::<_, ProvisionError>(())
    });

    Ok(ProvisionOutcome {
        mcp_url: format!("{worker_url}/mcp"),
        worker_url,
    })
}

/// Redeploys the bundled (newer) Worker over an existing one, preserving the
/// user's data, password, and connections. Reuses the deployed script's real
/// binding IDs; the password rides along via `keep_bindings`. Idempotent and
/// safe to retry. Reports progress through the Memory/Recall/Finish steps
/// (Space is skipped — the account already has its address).
pub async fn update_worker<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    worker_url: &str,
    auth_token: &str,
    vectorize: VectorizeTarget<'_>,
    progress: impl Fn(StepEvent),
) -> Result<(), ProvisionError> {
    let emit = |step: Step, status: StepStatus| progress(StepEvent { step, status });

    // The script to deploy to comes from the address being updated, NOT from the
    // bundled manifest.
    //
    // #257: deploys are a PUT, so taking the name from the manifest meant a brain
    // connected as `my-brain.acme.workers.dev` was "updated" by writing the
    // bundle to a script called `second-brain` in that account — creating a
    // Worker the user never asked for, or silently overwriting an unrelated one
    // that happened to hold the name. Every call below (`upload_assets`,
    // `deploy_worker`, `set_cron`, `enable_script_subdomain`) targets this one
    // value, so deriving it here fixes all of them at once.
    let script =
        crate::worker_url::script_of(worker_url).ok_or(ProvisionError::NotAWorkersDevAddress)?;
    let script = script.as_str();

    macro_rules! step {
        ($step:expr, $body:expr) => {{
            emit($step, StepStatus::Running);
            match $body.await {
                Ok(value) => {
                    emit($step, StepStatus::Done);
                    value
                }
                Err(e) => {
                    emit($step, StepStatus::Error);
                    return Err(e);
                }
            }
        }};
    }

    // Memory — reuse the database + key-value namespace already bound to the
    // deployed script; fall back to find-or-create only if a binding is absent.
    let (d1_id, kv_id, live_index) = step!(Step::Memory, async {
        let bindings = backend.get_script_bindings(script).await?;
        let d1_id = match binding_field(&bindings, "d1", "database_id") {
            Some(id) => id.to_string(),
            None => match backend.find_d1(&manifest.d1_name).await? {
                Some(id) => id,
                None => backend.create_d1(&manifest.d1_name).await?,
            },
        };
        let kv_id = match binding_field(&bindings, "kv_namespace", "namespace_id") {
            Some(id) => id.to_string(),
            None => match backend.find_kv(KV_TITLE).await? {
                Some(id) => id,
                None => backend.create_kv(KV_TITLE).await?,
            },
        };
        let live_index = binding_field(&bindings, "vectorize", "index_name").map(str::to_string);
        Ok::<_, ProvisionError>((d1_id, kv_id, live_index))
    });

    // Recall — the index this deploy binds. A migrated brain keeps its index
    // across routine updates (`keep_live_index`), provided that index still
    // exists; otherwise the caller's target is created when missing and bound.
    // The target is deliberately not the manifest's index: a migration (#248)
    // redeploys against a differently sized index, and checking the manifest
    // would recreate the index being abandoned.
    let index_name: String = step!(Step::Recall, async {
        if vectorize.keep_live_index {
            if let Some(live) = live_index.as_deref() {
                if live != vectorize.name && backend.vectorize_exists(live).await? {
                    return Ok::<_, ProvisionError>(live.to_string());
                }
            }
        }
        let created_now = !backend.vectorize_exists(vectorize.name).await?;
        if created_now {
            backend
                .create_vectorize(
                    vectorize.name,
                    vectorize.dimensions,
                    &manifest.vectorize_metric,
                )
                .await?;
            // A new index is filled by the re-embed that follows; it must filter from the start.
            ensure_workspace_metadata_index(backend, vectorize.name, true).await?;
        } else if let Err(e) = ensure_workspace_metadata_index(backend, vectorize.name, false).await
        {
            // A routine update must not start failing over an optional index.
            log::warn!(
                "update: could not check the workspace_id metadata index on {}: {e}",
                vectorize.name
            );
        }
        Ok(vectorize.name.to_string())
    });

    // Finish — upload the newer assets + Worker (password preserved), then verify.
    step!(Step::Finish, async {
        let assets_jwt = backend.upload_assets(script).await?;
        let metadata = build_update_metadata(manifest, &d1_id, &kv_id, &assets_jwt, &index_name);
        backend.deploy_worker(script, &metadata).await?;
        backend.set_cron(script, &manifest.cron).await?;
        backend.enable_script_subdomain(script).await?;

        let mut healthy = false;
        for attempt in 0..HEALTH_ATTEMPTS {
            match backend.health_ok(worker_url, auth_token).await {
                Ok(true) => {
                    healthy = true;
                    break;
                }
                // A wrong token here means the secret was NOT preserved — fail
                // rather than silently locking the user out. Deliberately not
                // the fresh-deploy ladder above: this poll uses the password the
                // app already had, so a refusal is a lost secret, and waiting
                // only delays telling the user they are locked out.
                Err(CfApiError::WorkerAuthRejected) => {
                    return Err(ProvisionError::WorkerAuthRejected)
                }
                Ok(false) | Err(_) => {}
            }
            if attempt + 1 < HEALTH_ATTEMPTS {
                backend.sleep(HEALTH_WAIT).await;
            }
        }
        if !healthy {
            return Err(ProvisionError::HealthCheckFailed);
        }
        Ok::<_, ProvisionError>(())
    });

    Ok(())
}

/// Replaces the brain's password and waits for it to take effect.
///
/// Returns only once the Worker authenticates the NEW token, so a caller may
/// treat success as "safe to persist locally".
///
/// The deployment is otherwise untouched: no assets are re-uploaded, no bindings
/// are rewritten, and no code is redeployed. Progress is reported as
/// [`Step::Secret`] then [`Step::Confirm`] — the two things that can fail, and
/// the two rows the rotation screen draws.
///
/// A failure here is *not* proof that the password is unchanged. The write and
/// the confirmation are two separate operations, and only the second one can
/// time out, so a caller must present the failure as "your new password may
/// already be live" rather than "nothing happened".
#[allow(dead_code)] // called by the #235 rotation flow landing alongside this
pub async fn rotate_secret<B: Backend>(
    backend: &B,
    worker_url: &str,
    new_token: &str,
    progress: impl Fn(StepEvent),
) -> Result<(), ProvisionError> {
    let emit = |step: Step, status: StepStatus| progress(StepEvent { step, status });

    // #257, and it bites harder here than it did there. The script name comes
    // from the address the user is actually connected to, never from the bundled
    // manifest: a brain reached at `my-brain.acme.workers.dev` would otherwise
    // have its password "changed" by writing AUTH_TOKEN onto a script called
    // `second-brain` — leaving the real brain on the old password (the user is
    // then locked out of nothing, but believes they rotated) while handing an
    // unrelated Worker a secret it never asked for.
    //
    // Derived before anything is emitted or written, so a brain on a custom
    // domain is refused without a half-started progress screen.
    let script =
        crate::worker_url::script_of(worker_url).ok_or(ProvisionError::NotAWorkersDevAddress)?;

    emit(Step::Secret, StepStatus::Running);
    if let Err(e) = backend.put_secret(&script, "AUTH_TOKEN", new_token).await {
        emit(Step::Secret, StepStatus::Error);
        return Err(e.into());
    }
    emit(Step::Secret, StepStatus::Done);

    // The write is asynchronous at the edge, so the point of this loop is to wait
    // out the propagation with the *new* token. The secret is PUT once, above:
    // re-sending it on every attempt would be a second write racing the first,
    // and would tell us nothing new.
    emit(Step::Confirm, StepStatus::Running);
    for attempt in 0..HEALTH_ATTEMPTS {
        // `auth_ok`, not `health_ok`, and the difference is the difference
        // between a recoverable rotation and an unrecoverable one.
        //
        // The full health check requires `ok && vectorize.ok`. A brain whose
        // vector index is degraded fails it on every attempt forever — so a
        // rotation gated on it writes the secret, never confirms, never persists,
        // and leaves the keychain on the old password while the brain is on the
        // new one. "Try again" then repeats that exact sequence for as long as
        // the index stays broken. All this gate has to establish is that the new
        // password opens the brain; the dashboard is where a degraded index gets
        // reported, and it is not this flow's business.
        match backend.auth_ok(worker_url, new_token).await {
            Ok(true) => {
                emit(Step::Confirm, StepStatus::Done);
                return Ok(());
            }
            // Read this next to `update_worker`'s health poll before changing
            // it: the two treat a 401 in opposite ways, on purpose.
            //
            // There, the poll uses the token the app already had, so a 401
            // means the redeploy dropped the secret — retrying would only
            // delay telling the user they are locked out, and it is terminal.
            //
            // Here the poll uses the token that was just written, so a 401
            // means the edge is still serving the *old* secret and the change
            // has not landed yet. It is the expected answer for the first few
            // seconds of every rotation. Making it terminal turns any deploy
            // slower than one probe into a reported failure — of a rotation
            // that then succeeds seconds later, leaving the user with a
            // password the app told them was not applied.
            Err(CfApiError::WorkerAuthRejected) => {}
            // Nothing answered yet — DNS/network still catching up.
            Ok(false) | Err(_) => {}
        }
        if attempt + 1 < HEALTH_ATTEMPTS {
            backend.sleep(HEALTH_WAIT).await;
        }
    }
    // Every attempt used up. The password may still be in force — see the note on
    // this function.
    emit(Step::Confirm, StepStatus::Error);
    Err(ProvisionError::HealthCheckFailed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn test_manifest() -> WorkerManifest {
        serde_json::from_value(serde_json::json!({
            "scriptName": "second-brain",
            "workerVersion": "2.0.0",
            "compatibilityDate": "2026-06-17",
            "compatibilityFlags": ["nodejs_compat"],
            "vars": { "VECTORIZE_GRACE_MS": "300000" },
            // All four schedules: nightly maintenance, the hourly integration sync
            // (its own budget, #290), nightly insight candidate accrual (its own
            // D1 subrequest budget), and weekly insight reasoning. The app has to
            // register every entry, not just the first.
            "cron": ["0 1 * * *", "30 * * * *", "45 1 * * *", "15 2 * * SUN"],
            "d1Binding": "DB",
            "d1Name": "second-brain-db",
            "vectorizeBinding": "VECTORIZE",
            "vectorizeName": "second-brain-vectors",
            "vectorizeDimensions": 384,
            "vectorizeMetric": "cosine",
            "kvBinding": "OAUTH_KV",
            "aiBinding": "AI",
            "rateLimits": [{ "name": "AUTH_RATE_LIMITER", "namespace_id": "4250001", "simple": { "limit": 30, "period": 60 } }]
        }))
        .unwrap()
    }

    fn test_brain_indexes() -> Vec<String> {
        vec![
            "second-brain-vectors".to_string(),
            "second-brain-vectors-768".to_string(),
        ]
    }

    #[derive(Default)]
    struct Fake {
        log: Mutex<Vec<String>>,
        existing_subdomain: Option<String>,
        existing_workers: Vec<String>,
        existing_d1: Option<String>,
        existing_kv: Option<String>,
        existing_vectorize: bool,
        d1_tables: Vec<String>,
        user_count: u64,
        real_memories: bool,
        other_user_data: bool,
        setup_test_vectors: u64,
        kv_overrides: Option<String>,
        kv_keys: Vec<String>,
        vector_count: u64,
        vector_count_missing: bool,
        vectorize_created_on: Option<String>,
        vectorize_dimensions: u32,
        vectorize_metric: String,
        other_script_bindings: Vec<(String, Vec<serde_json::Value>)>,
        created_d1: Mutex<Option<String>>,
        created_kv: Mutex<Option<String>>,
        created_vectorize: Mutex<Vec<String>>,
        kv_create_failures: Mutex<u32>,
        /// Index names to report as absent even when `existing_vectorize` is
        /// true, so a test can bind a script to an index that has since been
        /// deleted.
        missing_vectorize: Vec<String>,
        subdomain_rejections: Mutex<u32>,
        health_failures: Mutex<u32>,
        /// Probes to answer with a 401 before anything else, standing in for a
        /// secret that has not propagated to the edge yet.
        health_unauthorized: Mutex<u32>,
        /// Refusals scripted for the capture smoke test only, so a test about
        /// the write's propagation window does not have to share its script
        /// with the health poll's.
        capture_unauthorized: Mutex<u32>,
        /// Every probe of either kind, answered or not — a count the log cannot
        /// give, since the log only records the ones that pass.
        probe_calls: Mutex<u32>,
        /// How many times the control arm was asked — the behavioural difference
        /// between an exhausted-by-refusal ladder (which asks it) and one
        /// exhausted by anything else (which has no password question to ask).
        control_probes: Mutex<u32>,
        /// A brain that is up and authenticating with a broken vector index:
        /// `health_ok` answers no for as long as it lasts, `auth_ok` still says
        /// the password is good. This is the state that made a rotation gated on
        /// full health permanently unrecoverable.
        degraded_vector_index: bool,
        script_bindings: Vec<serde_json::Value>,
        last_deploy_metadata: Mutex<Option<serde_json::Value>>,
        /// `index:property` pairs that already have a metadata index.
        metadata_indexes: Mutex<Vec<String>>,
        /// Index names that hold vectors.
        populated_vectorize: Vec<String>,
        metadata_list_fails: bool,
    }

    impl Fake {
        fn log(&self, entry: impl Into<String>) {
            self.log.lock().unwrap().push(entry.into());
        }
        fn entries(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
        /// The half both probes share: the scripted refusals, spent in order, and
        /// the call count. `None` means nothing was scripted and the probe is
        /// free to answer for itself.
        fn scripted_probe(&self) -> Option<Result<bool, CfApiError>> {
            *self.probe_calls.lock().unwrap() += 1;
            let mut unauthorized = self.health_unauthorized.lock().unwrap();
            if *unauthorized > 0 {
                *unauthorized -= 1;
                return Some(Err(CfApiError::WorkerAuthRejected));
            }
            let mut failures = self.health_failures.lock().unwrap();
            if *failures > 0 {
                *failures -= 1;
                return Some(Ok(false));
            }
            None
        }
    }

    impl Backend for &Fake {
        async fn get_account_subdomain(&self) -> Result<Option<String>, CfApiError> {
            self.log("get_subdomain");
            Ok(self.existing_subdomain.clone())
        }
        async fn register_account_subdomain(&self, name: &str) -> Result<String, CfApiError> {
            let mut rejections = self.subdomain_rejections.lock().unwrap();
            if *rejections > 0 {
                *rejections -= 1;
                self.log(format!("register_subdomain_rejected:{name}"));
                return Err(CfApiError::Api {
                    code: 10000,
                    message: "taken".into(),
                });
            }
            self.log(format!("register_subdomain:{name}"));
            Ok(name.to_string())
        }
        async fn list_workers(&self) -> Result<Vec<String>, CfApiError> {
            self.log("list_workers");
            Ok(self.existing_workers.clone())
        }
        async fn find_d1(&self, _name: &str) -> Result<Option<String>, CfApiError> {
            self.log("find_d1");
            Ok(self
                .existing_d1
                .clone()
                .or_else(|| self.created_d1.lock().unwrap().clone()))
        }
        async fn create_d1(&self, name: &str) -> Result<String, CfApiError> {
            self.log(format!("create_d1:{name}"));
            let id = "d1-uuid-new".to_string();
            *self.created_d1.lock().unwrap() = Some(id.clone());
            Ok(id)
        }
        async fn d1_table_names(&self, _database_id: &str) -> Result<Vec<String>, CfApiError> {
            self.log("d1_tables");
            Ok(self.d1_tables.clone())
        }
        async fn d1_user_count(&self, _database_id: &str) -> Result<u64, CfApiError> {
            self.log("d1_users");
            Ok(self.user_count)
        }
        async fn d1_has_real_memories(&self, _database_id: &str) -> Result<bool, CfApiError> {
            self.log("d1_memories");
            Ok(self.real_memories)
        }
        async fn d1_has_other_user_data(&self, _database_id: &str) -> Result<bool, CfApiError> {
            self.log("d1_other_data");
            Ok(self.other_user_data)
        }
        async fn d1_setup_test_vector_allowance(
            &self,
            _database_id: &str,
        ) -> Result<u64, CfApiError> {
            self.log("d1_setup_vectors");
            Ok(self.setup_test_vectors)
        }
        async fn find_kv(&self, _title: &str) -> Result<Option<String>, CfApiError> {
            self.log("find_kv");
            Ok(self
                .existing_kv
                .clone()
                .or_else(|| self.created_kv.lock().unwrap().clone()))
        }
        async fn create_kv(&self, title: &str) -> Result<String, CfApiError> {
            self.log(format!("create_kv:{title}"));
            let mut failures = self.kv_create_failures.lock().unwrap();
            if *failures > 0 {
                *failures -= 1;
                return Err(CfApiError::Other("scripted KV failure".into()));
            }
            let id = "kv-id-new".to_string();
            *self.created_kv.lock().unwrap() = Some(id.clone());
            Ok(id)
        }
        async fn kv_get(&self, _namespace_id: &str, key: &str) -> Result<Option<String>, CfApiError> {
            self.log(format!("kv_get:{key}"));
            if key == "config:overrides" {
                Ok(self.kv_overrides.clone())
            } else {
                Ok(None)
            }
        }
        async fn kv_list_prefix(
            &self,
            _namespace_id: &str,
            prefix: &str,
        ) -> Result<Vec<String>, CfApiError> {
            self.log(format!("kv_list:{prefix}"));
            Ok(self
                .kv_keys
                .iter()
                .filter(|key| key.starts_with(prefix))
                .cloned()
                .collect())
        }
        async fn vectorize_exists(&self, name: &str) -> Result<bool, CfApiError> {
            self.log("find_vectorize");
            Ok((self.existing_vectorize
                && !self
                    .missing_vectorize
                    .iter()
                    .any(|candidate| candidate == name))
                || self
                    .created_vectorize
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|candidate| candidate == name))
        }
        async fn vectorize_config(&self, _name: &str) -> Result<VectorizeConfig, CfApiError> {
            self.log("vectorize_config");
            Ok(VectorizeConfig {
                dimensions: if self.vectorize_dimensions == 0 {
                    384
                } else {
                    self.vectorize_dimensions
                },
                metric: if self.vectorize_metric.is_empty() {
                    "cosine".into()
                } else {
                    self.vectorize_metric.clone()
                },
            })
        }
        async fn vectorize_created_on(&self, _name: &str) -> Result<Option<String>, CfApiError> {
            self.log("vectorize_created_on");
            Ok(self
                .vectorize_created_on
                .clone()
                .or_else(|| Some("created-1".into())))
        }
        async fn delete_vectorize(&self, name: &str) -> Result<(), CfApiError> {
            self.log(format!("delete_vectorize:{name}"));
            Ok(())
        }
        async fn create_vectorize(
            &self,
            name: &str,
            dimensions: u32,
            metric: &str,
        ) -> Result<(), CfApiError> {
            self.log(format!("create_vectorize:{name}:{dimensions}:{metric}"));
            self.created_vectorize
                .lock()
                .unwrap()
                .push(name.to_string());
            Ok(())
        }
        async fn vectorize_vector_count(&self, name: &str) -> Result<Option<u64>, CfApiError> {
            if self.vector_count_missing {
                return Ok(None);
            }
            if self.vector_count > 0 {
                return Ok(Some(self.vector_count));
            }
            Ok(Some(
                if self.populated_vectorize.iter().any(|n| n == name) {
                    12
                } else {
                    0
                },
            ))
        }
        async fn vectorize_metadata_indexes(&self, name: &str) -> Result<Vec<String>, CfApiError> {
            if self.metadata_list_fails {
                return Err(CfApiError::Other("scripted metadata list failure".into()));
            }
            let prefix = format!("{name}:");
            Ok(self
                .metadata_indexes
                .lock()
                .unwrap()
                .iter()
                .filter_map(|e| e.strip_prefix(&prefix).map(str::to_string))
                .collect())
        }
        async fn create_vectorize_metadata_index(
            &self,
            name: &str,
            property: &str,
            index_type: &str,
        ) -> Result<(), CfApiError> {
            self.log(format!(
                "create_metadata_index:{name}:{property}:{index_type}"
            ));
            self.metadata_indexes
                .lock()
                .unwrap()
                .push(format!("{name}:{property}"));
            Ok(())
        }
        async fn upload_assets(&self, script: &str) -> Result<String, CfApiError> {
            self.log(format!("upload_assets:{script}"));
            Ok("jwt-completion".into())
        }
        async fn deploy_worker(
            &self,
            script: &str,
            metadata: &serde_json::Value,
        ) -> Result<(), CfApiError> {
            self.log(format!(
                "deploy:{script}:{}",
                metadata["bindings"].as_array().unwrap().len()
            ));
            *self.last_deploy_metadata.lock().unwrap() = Some(metadata.clone());
            Ok(())
        }
        async fn get_script_bindings(
            &self,
            script: &str,
        ) -> Result<Vec<serde_json::Value>, CfApiError> {
            self.log(format!("get_script_bindings:{script}"));
            if let Some((_, bindings)) = self
                .other_script_bindings
                .iter()
                .find(|(name, _)| name == script)
            {
                return Ok(bindings.clone());
            }
            Ok(self.script_bindings.clone())
        }
        async fn set_cron(&self, _script: &str, crons: &[String]) -> Result<(), CfApiError> {
            self.log(format!("set_cron:{}", crons.join(",")));
            Ok(())
        }
        async fn enable_script_subdomain(&self, script: &str) -> Result<(), CfApiError> {
            self.log(format!("enable_subdomain:{script}"));
            Ok(())
        }
        async fn health_ok(&self, _url: &str, _token: &str) -> Result<bool, CfApiError> {
            if let Some(scripted) = self.scripted_probe() {
                return scripted;
            }
            if self.degraded_vector_index {
                // `ok && vectorize.ok` is what the real check requires, and this
                // half of it never recovers on its own.
                return Ok(false);
            }
            self.log("health_ok");
            Ok(true)
        }
        async fn auth_ok(&self, _url: &str, _token: &str) -> Result<bool, CfApiError> {
            if let Some(scripted) = self.scripted_probe() {
                return scripted;
            }
            // Deliberately blind to `degraded_vector_index`: the only question
            // this probe answers is whether the password was accepted.
            self.log("auth_ok");
            Ok(true)
        }
        async fn requires_auth(&self, _url: &str) -> Result<bool, CfApiError> {
            *self.control_probes.lock().unwrap() += 1;
            // The fake's answer stands in for a live brain: whatever refused
            // the ladder was the real deployment demanding credentials.
            Ok(true)
        }
        async fn put_secret(&self, script: &str, name: &str, text: &str) -> Result<(), CfApiError> {
            self.log(format!("put_secret:{script}:{name}:{text}"));
            Ok(())
        }
        async fn capture_ok(&self, _url: &str, _token: &str) -> Result<bool, CfApiError> {
            *self.probe_calls.lock().unwrap() += 1;
            let mut refused = self.capture_unauthorized.lock().unwrap();
            if *refused > 0 {
                *refused -= 1;
                return Err(CfApiError::WorkerAuthRejected);
            }
            drop(refused);
            self.log("capture_ok");
            Ok(true)
        }
        async fn sleep(&self, _duration: Duration) {}
    }

    #[tokio::test]
    async fn fresh_account_provisions_everything() {
        let fake = Fake::default();
        let outcome = provision(
            &&fake,
            &test_manifest(),
            "My Account",
            "pw-123456789012",
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(
            outcome.worker_url,
            "https://second-brain.my-account.workers.dev"
        );
        assert_eq!(outcome.mcp_url, format!("{}/mcp", outcome.worker_url));
        let log = fake.entries();
        assert!(log.contains(&"register_subdomain:my-account".to_string()));
        assert!(log.contains(&"create_d1:second-brain-db".to_string()));
        assert!(log.contains(&"create_kv:second-brain-oauth".to_string()));
        assert!(log.contains(&"create_vectorize:second-brain-vectors:384:cosine".to_string()));
        let at = |e: &str| log.iter().position(|l| l == e).unwrap();
        assert!(
            at("create_metadata_index:second-brain-vectors:workspace_id:string")
                > at("create_vectorize:second-brain-vectors:384:cosine")
        );
        // 5 fixed bindings + 1 var + 1 rate limiter
        assert!(log.contains(&"deploy:second-brain:7".to_string()));
        assert!(log.contains(&"set_cron:0 1 * * *,30 * * * *,45 1 * * *,15 2 * * SUN".to_string()));
        assert!(log.contains(&"health_ok".to_string()));
        assert!(log.contains(&"capture_ok".to_string()));
    }

    #[tokio::test]
    async fn rerun_is_stopped_before_redeploying_an_existing_brain() {
        let fake = Fake {
            existing_subdomain: Some("already-there".into()),
            existing_workers: vec!["second-brain".into()],
            existing_d1: Some("d1-existing".into()),
            existing_kv: Some("kv-existing".into()),
            existing_vectorize: true,
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1-existing" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "second-brain-vectors" }),
            ],
            ..Default::default()
        };
        let guard = preflight_account(
            &&fake,
            &test_manifest(),
            &test_brain_indexes(),
            &CreatedResources::default(),
        )
        .await
        .unwrap();
        assert_eq!(
            guard,
            ProvisionPreflight::ExistingBrain {
                url: "https://second-brain.already-there.workers.dev".into()
            }
        );
        let log = fake.entries();
        for read in [
            "get_subdomain",
            "list_workers",
            "find_d1",
            "find_kv",
            "find_vectorize",
            "get_script_bindings:second-brain",
        ] {
            assert!(
                log.contains(&read.to_string()),
                "preflight skipped the {read} ownership check: {log:?}"
            );
        }
        assert!(
            !log.iter().any(|entry| {
                entry.starts_with("create_")
                    || entry.starts_with("register_subdomain")
                    || entry.starts_with("upload_assets")
                    || entry.starts_with("deploy:")
                    || entry.starts_with("set_cron")
                    || entry.starts_with("enable_subdomain")
            }),
            "the guard must return before every mutation: {log:?}"
        );
    }

    #[tokio::test]
    async fn a_brain_on_a_migrated_index_preflights_as_existing() {
        let fake = Fake {
            existing_subdomain: Some("already-there".into()),
            existing_workers: vec!["second-brain".into()],
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1-existing" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "second-brain-vectors-768" }),
            ],
            ..Default::default()
        };

        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::ExistingBrain {
                url: "https://second-brain.already-there.workers.dev".into()
            },
            "a migrated brain must not be downgraded to a web-app name conflict"
        );
    }

    #[tokio::test]
    async fn retry_accepts_the_d1_created_earlier_in_the_same_session() {
        let fake = Fake {
            kv_create_failures: Mutex::new(1),
            ..Default::default()
        };
        let manifest = test_manifest();
        let mut created = CreatedResources::default();

        let first_error = provision_recording(
            &&fake,
            &manifest,
            "Account",
            "pw-123456789012",
            &mut created,
            |_| {},
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(matches!(
            first_error,
            ProvisionError::Api(CfApiError::Other(_))
        ));
        assert!(created.owns_d1("second-brain-db", "d1-uuid-new"));

        assert_eq!(
            preflight_account(&&fake, &manifest, &test_brain_indexes(), &created)
                .await
                .unwrap(),
            ProvisionPreflight::Clear,
            "the exact D1 this session created must not lock out its retry"
        );

        provision_recording(
            &&fake,
            &manifest,
            "Account",
            "pw-123456789012",
            &mut created,
            |_| {},
            |_| {},
        )
        .await
        .expect("the retry proceeds past the guard and finishes provisioning");
        assert_eq!(
            fake.entries()
                .iter()
                .filter(|entry| entry.as_str() == "create_d1:second-brain-db")
                .count(),
            1,
            "the retry must reuse only the D1 whose ID was recorded"
        );
    }

    #[tokio::test]
    async fn another_session_offers_to_finish_unrecorded_d1_residue() {
        let fake = Fake {
            kv_create_failures: Mutex::new(1),
            ..Default::default()
        };
        let manifest = test_manifest();
        let mut first_session = CreatedResources::default();
        let _ = provision_recording(
            &&fake,
            &manifest,
            "Account",
            "pw-123456789012",
            &mut first_session,
            |_| {},
            |_| {},
        )
        .await;

        assert_eq!(
            preflight_account(
                &&fake,
                &manifest,
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::UnfinishedSetup,
            "unrecorded leftovers that still look like Second Brain storage are offered for adoption"
        );
    }

    #[tokio::test]
    async fn retry_after_restart_reuses_the_persisted_record() {
        let fake = Fake {
            kv_create_failures: Mutex::new(1),
            ..Default::default()
        };
        let manifest = test_manifest();
        let mut created = CreatedResources::default();
        let _ = provision_recording(
            &&fake,
            &manifest,
            "Account",
            "pw-123456789012",
            &mut created,
            |_| {},
            |_| {},
        )
        .await;

        let persisted: CreatedResources =
            serde_json::from_value(serde_json::to_value(&created).unwrap()).unwrap();
        assert_eq!(
            preflight_account(&&fake, &manifest, &test_brain_indexes(), &persisted)
                .await
                .unwrap(),
            ProvisionPreflight::Clear,
            "a retry after restart must reuse the identifiers this install recorded"
        );
    }

    #[tokio::test]
    async fn a_worker_name_without_brain_bindings_is_a_web_app_conflict() {
        let fake = Fake {
            existing_subdomain: Some("account-name".into()),
            existing_workers: vec!["second-brain".into()],
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "other" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "unrelated-index" }),
            ],
            ..Default::default()
        };

        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::WebApp
            },
            "a conventional script name is never ownership proof"
        );
        assert!(!fake
            .entries()
            .iter()
            .any(|entry| entry.starts_with("deploy:")));
    }

    #[tokio::test]
    async fn unrecorded_second_brain_leftovers_are_an_unfinished_setup() {
        for fake in [
            Fake {
                existing_d1: Some("unowned-d1".into()),
                ..Default::default()
            },
            Fake {
                existing_kv: Some("unowned-kv".into()),
                ..Default::default()
            },
            Fake {
                existing_vectorize: true,
                ..Default::default()
            },
        ] {
            assert_eq!(
                preflight_account(
                    &&fake,
                    &test_manifest(),
                    &test_brain_indexes(),
                    &CreatedResources::default(),
                )
                .await
                .unwrap(),
                ProvisionPreflight::UnfinishedSetup
            );
        }
    }

    #[tokio::test]
    async fn adopting_partial_leftovers_creates_only_the_missing_pieces() {
        let fake = Fake {
            existing_d1: Some("leftover-d1".into()),
            existing_kv: Some("leftover-kv".into()),
            d1_tables: vec!["entries".into()],
            ..Default::default()
        };
        let manifest = test_manifest();
        let mut created = CreatedResources::default();
        record_live_resources(&&fake, &manifest, &mut created)
            .await
            .unwrap();
        assert_eq!(
            preflight_account(&&fake, &manifest, &test_brain_indexes(), &created)
                .await
                .unwrap(),
            ProvisionPreflight::Clear
        );
        provision_recording(
            &&fake,
            &manifest,
            "Account",
            "pw-123456789012",
            &mut created,
            |_| {},
            |_| {},
        )
        .await
        .unwrap();
        let log = fake.entries();
        assert!(!log.iter().any(|entry| entry.starts_with("create_d1:")));
        assert!(!log.iter().any(|entry| entry.starts_with("create_kv:")));
        assert!(log
            .iter()
            .any(|entry| entry.starts_with("create_vectorize:second-brain-vectors")));
        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let find = |ty: &str| bindings.iter().find(|b| b["type"] == ty).unwrap();
        assert_eq!(find("d1")["database_id"], "leftover-d1");
        assert_eq!(find("kv_namespace")["namespace_id"], "leftover-kv");
    }

    #[tokio::test]
    async fn unrelated_d1_schema_is_still_refused() {
        let fake = Fake {
            existing_d1: Some("other-d1".into()),
            d1_tables: vec!["notes".into(), "users_backup".into()],
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::MemoryStorage
            }
        );
    }

    #[tokio::test]
    async fn incompatible_vectorize_index_is_still_refused() {
        let fake = Fake {
            existing_vectorize: true,
            vectorize_dimensions: 768,
            vectorize_metric: "cosine".into(),
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::SmartSearch
            }
        );
    }

    #[tokio::test]
    async fn storage_bound_to_another_worker_is_still_refused() {
        let fake = Fake {
            existing_workers: vec!["notes".into()],
            existing_d1: Some("shared-d1".into()),
            other_script_bindings: vec![(
                "notes".into(),
                vec![serde_json::json!({ "type": "d1", "name": "DB", "database_id": "shared-d1" })],
            )],
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::MemoryStorage
            }
        );
    }

    #[tokio::test]
    async fn team_storage_is_refused_without_adopting_it() {
        let fake = Fake {
            existing_d1: Some("team-d1".into()),
            d1_tables: vec!["entries".into(), "users".into(), "memberships".into()],
            user_count: 2,
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::TeamStorage
        );
        let unfinished =
            inspect_unfinished_setup(&&fake, &test_manifest(), &CreatedResources::default())
                .await
                .unwrap()
                .unwrap();
        assert!(!unfinished.adoptable);
        assert!(unfinished.team);
    }

    #[tokio::test]
    async fn a_bootstrapped_solo_brain_is_not_team_storage() {
        let fake = Fake {
            existing_d1: Some("solo-d1".into()),
            d1_tables: vec![
                "entries".into(),
                "users".into(),
                "memberships".into(),
                "entries_fts".into(),
                "entries_fts_content".into(),
            ],
            user_count: 1,
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::UnfinishedSetup
        );
    }

    #[tokio::test]
    async fn stored_team_mode_on_is_team_storage_even_with_one_user() {
        let fake = Fake {
            existing_d1: Some("solo-d1".into()),
            existing_kv: Some("solo-kv".into()),
            d1_tables: vec!["entries".into(), "users".into()],
            user_count: 1,
            kv_overrides: Some(r#"{"TEAM_MODE":"on"}"#.into()),
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::TeamStorage
        );
    }

    #[tokio::test]
    async fn leftover_memories_are_refused_on_unrecorded_and_journaled_storage() {
        let fake = Fake {
            existing_d1: Some("used-d1".into()),
            d1_tables: vec!["entries".into(), "entries_trash".into()],
            real_memories: true,
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::MemoriesFound
        );
        let mut created = CreatedResources::default();
        created.record_d1("second-brain-db", "used-d1");
        assert_eq!(
            preflight_account(&&fake, &test_manifest(), &test_brain_indexes(), &created)
                .await
                .unwrap(),
            ProvisionPreflight::MemoriesFound,
            "journaled storage with real memories must not be reused"
        );
        let unfinished =
            inspect_unfinished_setup(&&fake, &test_manifest(), &created)
                .await
                .unwrap()
                .unwrap();
        assert!(!unfinished.adoptable);
        assert!(unfinished.memories);
    }

    #[tokio::test]
    async fn leftover_projects_capsules_and_push_subscriptions_are_refused() {
        let fake = Fake {
            existing_d1: Some("used-d1".into()),
            d1_tables: vec!["entries".into(), "projects".into()],
            other_user_data: true,
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::MemoriesFound
        );
    }

    #[tokio::test]
    async fn leftover_kv_grants_and_integrations_are_refused() {
        let fake = Fake {
            existing_kv: Some("used-kv".into()),
            kv_keys: vec!["grant:user:1".into(), "integrations:github".into()],
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::MemoriesFound
        );
    }

    #[tokio::test]
    async fn leftover_vectors_without_the_setup_memory_are_refused() {
        let fake = Fake {
            existing_vectorize: true,
            vector_count: 3,
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::MemoriesFound
        );
    }

    #[tokio::test]
    async fn setup_test_memory_vectors_are_allowed() {
        let fake = Fake {
            existing_d1: Some("setup-d1".into()),
            existing_vectorize: true,
            d1_tables: vec!["entries".into()],
            setup_test_vectors: 1,
            vector_count: 1,
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::UnfinishedSetup
        );
    }

    #[tokio::test]
    async fn invalid_config_overrides_are_refused() {
        let fake = Fake {
            existing_d1: Some("solo-d1".into()),
            existing_kv: Some("solo-kv".into()),
            d1_tables: vec!["entries".into(), "users".into()],
            user_count: 1,
            kv_overrides: Some("{not-json".into()),
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::MemoryStorage
            }
        );
    }

    #[tokio::test]
    async fn missing_vector_count_fails_closed() {
        let fake = Fake {
            existing_vectorize: true,
            vector_count_missing: true,
            ..Default::default()
        };
        assert!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn journaled_storage_still_runs_the_safety_checks() {
        let fake = Fake {
            existing_d1: Some("owned-d1".into()),
            existing_workers: vec!["other-app".into()],
            other_script_bindings: vec![(
                "other-app".into(),
                vec![
                    serde_json::json!({ "type": "d1", "name": "OTHER", "database_id": "unrelated" }),
                    serde_json::json!({ "type": "d1", "name": "DB", "database_id": "owned-d1" }),
                ],
            )],
            d1_tables: vec!["entries".into()],
            ..Default::default()
        };
        let mut created = CreatedResources::default();
        created.record_d1("second-brain-db", "owned-d1");
        assert_eq!(
            preflight_account(&&fake, &test_manifest(), &test_brain_indexes(), &created)
                .await
                .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::MemoryStorage
            }
        );
    }

    #[tokio::test]
    async fn find_does_not_offer_finish_when_a_second_brain_worker_exists() {
        let fake = Fake {
            existing_workers: vec!["second-brain".into()],
            existing_d1: Some("leftover-d1".into()),
            d1_tables: vec!["entries".into()],
            ..Default::default()
        };
        assert_eq!(
            inspect_unfinished_setup(&&fake, &test_manifest(), &CreatedResources::default())
                .await
                .unwrap(),
            None
        );
    }

    #[test]
    fn second_brain_tables_cover_the_real_schema() {
        let schema = include_str!("../../../../db/schema.sql");
        let init = include_str!("../../../../src/db/init.ts");
        let mut expected = std::collections::BTreeSet::new();
        for source in [schema, init] {
            for line in source.lines() {
                let trimmed = line.trim().trim_start_matches('`');
                for prefix in [
                    "CREATE TABLE IF NOT EXISTS ",
                    "CREATE TABLE ",
                    "CREATE VIRTUAL TABLE IF NOT EXISTS ",
                    "CREATE VIRTUAL TABLE ",
                ] {
                    if let Some(rest) = trimmed.strip_prefix(prefix) {
                        let name = rest.split([' ', '(']).next().unwrap_or("");
                        if name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                            && !name.is_empty()
                            && name != "IF"
                        {
                            expected.insert(name.to_string());
                        }
                        break;
                    }
                }
            }
        }
        for shadow in [
            "entries_fts_data",
            "entries_fts_idx",
            "entries_fts_content",
            "entries_fts_docsize",
            "entries_fts_config",
        ] {
            expected.insert(shadow.into());
        }
        for name in &expected {
            assert!(
                table_looks_like_second_brain(name),
                "{name} is in the real schema but missing from SECOND_BRAIN_TABLES"
            );
        }
        assert!(expected.contains("entries_fts_content"));
    }

    #[tokio::test]
    async fn find_flow_reports_unfinished_setup_when_only_storage_remains() {
        let fake = Fake {
            existing_d1: Some("leftover-d1".into()),
            existing_kv: Some("leftover-kv".into()),
            existing_vectorize: true,
            ..Default::default()
        };
        let unfinished =
            inspect_unfinished_setup(&&fake, &test_manifest(), &CreatedResources::default())
                .await
                .unwrap()
                .expect("find should describe leftover storage as unfinished");
        assert!(unfinished.adoptable);
        assert!(!unfinished.team);
    }

    #[tokio::test]
    async fn taken_subdomain_retries_with_suffix() {
        let fake = Fake {
            subdomain_rejections: Mutex::new(1),
            ..Default::default()
        };
        provision(
            &&fake,
            &test_manifest(),
            "Taken Name",
            "pw-123456789012",
            |_| {},
        )
        .await
        .unwrap();
        let log = fake.entries();
        assert!(log.contains(&"register_subdomain_rejected:taken-name".to_string()));
        assert!(log
            .iter()
            .any(|l| l.starts_with("register_subdomain:taken-name-")));
    }

    #[tokio::test]
    async fn health_check_retries_until_live() {
        let fake = Fake {
            health_failures: Mutex::new(3),
            ..Default::default()
        };
        provision(&&fake, &test_manifest(), "acct", "pw-123456789012", |_| {})
            .await
            .unwrap();
        assert!(fake.entries().contains(&"capture_ok".to_string()));
    }

    /// A brain refusing its freshly deployed password is what a real redeploy
    /// looks like for a few seconds at the edge — every node still serving the
    /// previous version holds the previous secret. Setup must ride that out,
    /// exactly as a rotation's confirm poll does; aborting on the first refusal
    /// turned a normal deployment into "your Cloudflare sign-in expired"
    /// (discussion #315).
    #[tokio::test]
    async fn setup_rides_out_the_deployed_password_propagating() {
        let fake = Fake {
            health_unauthorized: Mutex::new(3),
            ..Default::default()
        };
        provision(&&fake, &test_manifest(), "acct", "pw-123456789012", |_| {})
            .await
            .unwrap();

        // Three refusals spent by the poll, one green probe, then the capture
        // write — which only happens when the poll let setup through.
        assert_eq!(
            *fake.probe_calls.lock().unwrap(),
            5,
            "the poll must retry through refusals, not abort on the first"
        );
        assert!(fake.entries().contains(&"capture_ok".to_string()));
    }

    /// …but a brain that refuses every probe never came around, and the failure
    /// has to say *that* rather than "didn't answer its health check": the two
    /// need different responses from the person reading the screen, and only one
    /// of them was being blamed on Cloudflare.
    #[tokio::test]
    async fn setup_names_a_brain_that_never_accepted_its_password() {
        let fake = Fake {
            health_unauthorized: Mutex::new(HEALTH_ATTEMPTS + 5),
            ..Default::default()
        };
        let err = provision(&&fake, &test_manifest(), "acct", "pw-123456789012", |_| {})
            .await
            .unwrap_err();

        assert!(
            matches!(err, ProvisionError::WorkerAuthRejected),
            "expected WorkerAuthRejected, got {err:?}"
        );
        assert_eq!(
            *fake.probe_calls.lock().unwrap(),
            HEALTH_ATTEMPTS,
            "every attempt is used before giving up — but no more"
        );
        assert!(
            !err.to_string().contains("Cloudflare"),
            "the brain's own refusal must not be dressed up as a sign-in problem: {err}"
        );
    }

    /// The capture write rides the same propagation window the poll just rode
    /// out: an edge node serving the previous secret can refuse `/capture` too.
    /// Its refusal gets the same patience, without turning a real `Ok(false)`
    /// into a retry loop.
    #[tokio::test]
    async fn capture_smoke_test_rides_out_the_same_window() {
        let fake = Fake {
            capture_unauthorized: Mutex::new(2),
            ..Default::default()
        };
        provision(&&fake, &test_manifest(), "acct", "pw-123456789012", |_| {})
            .await
            .unwrap();
        assert!(
            fake.entries().contains(&"capture_ok".to_string()),
            "the write must land once the window closes: {:?}",
            fake.entries()
        );
    }

    /// The control arm is asked exactly when refusals — and nothing else —
    /// exhaust the ladder: that is the one failure whose cause the refused
    /// probes cannot name. A brain that never answered is a different failure
    /// with no password question in it.
    #[tokio::test]
    async fn the_control_probe_is_asked_when_refusals_exhaust_the_ladder() {
        let refused = Fake {
            health_unauthorized: Mutex::new(HEALTH_ATTEMPTS + 5),
            ..Default::default()
        };
        let _ = provision(
            &&refused,
            &test_manifest(),
            "acct",
            "pw-123456789012",
            |_| {},
        )
        .await;
        assert_eq!(
            *refused.control_probes.lock().unwrap(),
            1,
            "exhausted by refusals: ask whether what refused us was really the \
             deployment just uploaded"
        );

        let unanswered = Fake {
            health_failures: Mutex::new(HEALTH_ATTEMPTS + 5),
            ..Default::default()
        };
        let err = provision(
            &&unanswered,
            &test_manifest(),
            "acct",
            "pw-123456789012",
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ProvisionError::HealthCheckFailed));
        assert_eq!(
            *unanswered.control_probes.lock().unwrap(),
            0,
            "nothing refused anything here, so there is no password question to ask"
        );
    }

    #[tokio::test]
    async fn progress_events_cover_all_steps() {
        let fake = Fake::default();
        let events = Mutex::new(Vec::new());
        provision(&&fake, &test_manifest(), "acct", "pw-123456789012", |e| {
            events.lock().unwrap().push((e.step, e.status));
        })
        .await
        .unwrap();
        let events = events.into_inner().unwrap();
        for step in [Step::Space, Step::Memory, Step::Recall, Step::Finish] {
            assert!(events.contains(&(step, StepStatus::Running)));
            assert!(events.contains(&(step, StepStatus::Done)));
        }
    }

    #[test]
    fn metadata_has_exact_binding_shape() {
        let m = test_manifest();
        let meta = build_worker_metadata(&m, "d1-uuid", "kv-id", "secret-pw", "jwt-1");
        assert_eq!(meta["main_module"], "worker.js");
        assert_eq!(meta["compatibility_date"], "2026-06-17");
        let bindings = meta["bindings"].as_array().unwrap();
        let find = |ty: &str| bindings.iter().find(|b| b["type"] == ty).unwrap();
        assert_eq!(find("d1")["name"], "DB");
        assert_eq!(find("d1")["database_id"], "d1-uuid");
        assert_eq!(find("vectorize")["index_name"], "second-brain-vectors");
        assert_eq!(find("kv_namespace")["namespace_id"], "kv-id");
        assert_eq!(find("ai")["name"], "AI");
        assert_eq!(find("secret_text")["text"], "secret-pw");
        assert_eq!(find("plain_text")["name"], "VECTORIZE_GRACE_MS");
        assert_eq!(
            find("ratelimit"),
            &serde_json::json!({ "type": "ratelimit", "name": "AUTH_RATE_LIMITER", "namespace_id": "4250001", "simple": { "limit": 30, "period": 60 } })
        );
        assert_eq!(meta["assets"]["jwt"], "jwt-1");
    }

    #[tokio::test]
    async fn update_reuses_deployed_bindings_and_preserves_secret() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "real-d1-id" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "real-kv-id" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "second-brain-vectors" }),
                serde_json::json!({ "type": "secret_text", "name": "AUTH_TOKEN" }),
            ],
            existing_vectorize: true,
            // A brain in use: its index holds vectors, so not even a metadata index is added.
            populated_vectorize: vec!["second-brain-vectors".into()],
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://second-brain.acme.workers.dev",
            "stored-token",
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap();

        let log = fake.entries();
        assert!(log.contains(&"get_script_bindings:second-brain".to_string()));
        // Never re-created the resources that already exist.
        assert!(!log.iter().any(|l| l.starts_with("create_")));

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        // Reused the real binding IDs from the deployed script.
        let bindings = meta["bindings"].as_array().unwrap();
        let find = |ty: &str| bindings.iter().find(|b| b["type"] == ty).unwrap();
        assert_eq!(find("d1")["database_id"], "real-d1-id");
        assert_eq!(find("kv_namespace")["namespace_id"], "real-kv-id");
        // A brain deployed before the limiter existed gains it on update.
        assert_eq!(find("ratelimit")["name"], "AUTH_RATE_LIMITER");
        // Password preserved, not re-sent.
        assert!(!bindings.iter().any(|b| b["type"] == "secret_text"));
        assert_eq!(
            meta["keep_bindings"],
            serde_json::json!(["secret_text", "secret_key"])
        );
    }

    /// A brain moved to another reading by an embedding migration must stay
    /// there across "update your brain". Before this, a routine update passed
    /// the shipped index and keep_bindings preserved only secrets, so every
    /// migrated brain was silently rebound to the 384-dimension index while KV
    /// still named the migrated model.
    #[tokio::test]
    async fn update_keeps_a_migrated_index_bound() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "real-d1-id" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "real-kv-id" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "second-brain-vectors-1024" }),
            ],
            existing_vectorize: true,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://second-brain.acme.workers.dev",
            "stored-token",
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap();

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "second-brain-vectors-1024");
        assert!(!fake
            .entries()
            .iter()
            .any(|l| l.starts_with("create_vectorize")));
    }

    /// The bound index can be gone (finish_embedding_migration deleted it and a
    /// redeploy was rolled back). Then the shipped index is the only safe
    /// target: recreating the suffixed name at the shipped size would produce
    /// an index whose name promises one dimension count and holds another.
    #[tokio::test]
    async fn update_falls_back_to_the_shipped_index_when_the_bound_one_is_gone() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "second-brain-vectors-1024" }),
            ],
            existing_vectorize: true,
            missing_vectorize: vec!["second-brain-vectors-1024".into()],
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://second-brain.acme.workers.dev",
            "stored-token",
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap();

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "second-brain-vectors");
    }

    /// A migration is the one deploy whose job is to change the binding.
    #[tokio::test]
    async fn a_migration_deploy_moves_the_binding_off_the_live_index() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "second-brain-vectors" }),
            ],
            existing_vectorize: false,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://second-brain.acme.workers.dev",
            "stored-token",
            VectorizeTarget {
                name: "second-brain-vectors-768",
                dimensions: 768,
                keep_live_index: false,
            },
            |_| {},
        )
        .await
        .unwrap();

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "second-brain-vectors-768");
        assert!(fake
            .entries()
            .contains(&"create_vectorize:second-brain-vectors-768:768:cosine".to_string()));
        assert!(fake.entries().contains(
            &"create_metadata_index:second-brain-vectors-768:workspace_id:string".to_string()
        ));
    }

    /// The workspace_id metadata index (#394) only filters vectors written after it
    /// exists, so an update adds it to an empty index and never to a populated one.
    async fn routine_update(fake: &Fake) {
        update_worker(
            &fake,
            &test_manifest(),
            "https://second-brain.acme.workers.dev",
            "stored-token",
            VectorizeTarget {
                name: "second-brain-vectors",
                dimensions: 384,
                keep_live_index: false,
            },
            |_| {},
        )
        .await
        .unwrap();
    }
    fn created_metadata_index(fake: &Fake) -> bool {
        fake.entries()
            .iter()
            .any(|l| l.starts_with("create_metadata_index:"))
    }

    #[tokio::test]
    async fn an_update_adds_the_metadata_index_to_an_empty_index() {
        let fake = Fake {
            existing_vectorize: true,
            ..Default::default()
        };
        routine_update(&fake).await;
        assert!(fake.entries().contains(
            &"create_metadata_index:second-brain-vectors:workspace_id:string".to_string()
        ));
    }

    #[tokio::test]
    async fn an_update_leaves_a_populated_index_without_the_metadata_index_alone() {
        let fake = Fake {
            existing_vectorize: true,
            populated_vectorize: vec!["second-brain-vectors".into()],
            ..Default::default()
        };
        routine_update(&fake).await;
        assert!(!created_metadata_index(&fake));
    }

    #[tokio::test]
    async fn an_update_does_not_recreate_an_existing_metadata_index() {
        let fake = Fake {
            existing_vectorize: true,
            metadata_indexes: Mutex::new(vec!["second-brain-vectors:workspace_id".into()]),
            ..Default::default()
        };
        routine_update(&fake).await;
        assert!(!created_metadata_index(&fake));
    }

    #[tokio::test]
    async fn an_update_still_deploys_when_the_metadata_index_check_fails() {
        let fake = Fake {
            existing_vectorize: true,
            metadata_list_fails: true,
            ..Default::default()
        };
        routine_update(&fake).await;
        assert!(fake.last_deploy_metadata.lock().unwrap().is_some());
    }

    /// A first setup that created the index but stopped before its metadata index
    /// gets it on the retry, because the index is still empty.
    #[tokio::test]
    async fn a_retried_setup_adds_the_metadata_index_to_its_empty_index() {
        let fake = Fake {
            existing_vectorize: true,
            ..Default::default()
        };
        provision(
            &&fake,
            &test_manifest(),
            "My Account",
            "pw-123456789012",
            |_| {},
        )
        .await
        .unwrap();
        assert!(!fake
            .entries()
            .iter()
            .any(|l| l.starts_with("create_vectorize")));
        assert!(fake.entries().contains(
            &"create_metadata_index:second-brain-vectors:workspace_id:string".to_string()
        ));
    }

    /// The inversion guard's other half. An update polls with the password the
    /// app already had, so a refusal means the redeploy dropped the secret and
    /// waiting cannot help — it fails on the first refusal, and names the
    /// password rather than the health check, because the honest answer is what
    /// stops someone from retrying an update that can only fail again.
    #[tokio::test]
    async fn update_fails_fast_when_the_preserved_password_is_refused() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "kv" }),
            ],
            health_unauthorized: Mutex::new(HEALTH_ATTEMPTS + 5),
            ..Default::default()
        };
        let err = update_worker(
            &&fake,
            &test_manifest(),
            "https://second-brain.acme.workers.dev",
            "stored-token",
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(
            matches!(err, ProvisionError::WorkerAuthRejected),
            "expected WorkerAuthRejected, got {err:?}"
        );
        assert_eq!(
            *fake.probe_calls.lock().unwrap(),
            1,
            "terminal on the first refusal: retrying an update whose secret was \
             dropped only delays telling the user"
        );
    }

    /// #257 — the update deploys to the script named by the address it was
    /// given, never to the one in the bundled manifest.
    ///
    /// Deploys are a `PUT`. Taking the name from the manifest meant a brain
    /// connected as `my-brain.acme.workers.dev` was "updated" by writing the
    /// bundle to a script called `second-brain` in that account: creating a
    /// Worker the user never asked for, or silently overwriting an unrelated one
    /// that happened to hold the name.
    #[tokio::test]
    async fn update_targets_the_script_named_by_the_address() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "kv" }),
            ],
            existing_vectorize: true,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://my-brain.acme.workers.dev",
            "tok",
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap();

        let log = fake.entries();
        for expected in [
            "get_script_bindings:my-brain",
            "upload_assets:my-brain",
            "enable_subdomain:my-brain",
        ] {
            assert!(
                log.contains(&expected.to_string()),
                "expected {expected} in {log:?}"
            );
        }
        assert!(
            log.iter().any(|l| l.starts_with("deploy:my-brain:")),
            "the bundle must be deployed to my-brain: {log:?}"
        );

        // And the manifest's name was never touched. Checked per call rather than
        // as a substring search, because the Vectorize index is legitimately
        // named `second-brain-vectors`.
        for forbidden in [
            "get_script_bindings:second-brain",
            "upload_assets:second-brain",
            "enable_subdomain:second-brain",
            "deploy:second-brain",
        ] {
            assert!(
                !log.iter().any(|l| l.starts_with(forbidden)),
                "the update reached for the manifest name: {forbidden} in {log:?}"
            );
        }
    }

    /// #248 — a migration redeploy binds the index it is moving *to*, and creates
    /// that one if it is missing.
    ///
    /// The step used to check the manifest's index. On a migration that is exactly
    /// backwards: it would recreate the index being abandoned and never create the
    /// one the binding is about to point at, leaving the brain reading an index
    /// that does not exist.
    #[tokio::test]
    async fn a_migration_redeploy_binds_and_creates_the_target_index() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "kv" }),
            ],
            // The target does not exist yet — this is the first move to it.
            existing_vectorize: false,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://second-brain.acme.workers.dev",
            "tok",
            VectorizeTarget {
                name: "second-brain-vectors-768",
                dimensions: 768,
                keep_live_index: false,
            },
            |_| {},
        )
        .await
        .unwrap();

        let log = fake.entries();
        assert!(
            log.contains(&"create_vectorize:second-brain-vectors-768:768:cosine".to_string()),
            "must create the target index at its own size: {log:?}"
        );
        assert!(
            !log.iter()
                .any(|l| l.starts_with("create_vectorize:second-brain-vectors:")),
            "must not recreate the index being abandoned: {log:?}"
        );

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "second-brain-vectors-768");

        // Updating an existing install has to re-register the whole schedule set.
        // A user who installed before the integration sync got its own trigger
        // only picks it up here, and only if every entry is sent.
        assert!(
            log.contains(&"set_cron:0 1 * * *,30 * * * *,45 1 * * *,15 2 * * SUN".to_string()),
            "update must set every schedule the manifest carries: {log:?}"
        );
    }

    /// A routine update must keep binding what the build ships with, or every
    /// update would quietly move users between indexes.
    #[tokio::test]
    async fn a_routine_update_binds_the_shipped_index() {
        let manifest = test_manifest();
        let fake = Fake {
            existing_vectorize: true,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &manifest,
            "https://second-brain.acme.workers.dev",
            "tok",
            VectorizeTarget::shipped(&manifest),
            |_| {},
        )
        .await
        .unwrap();

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "second-brain-vectors");
    }

    /// A brain on its own domain has no script name to derive, so the update
    /// refuses *before* touching the account rather than guessing one.
    #[tokio::test]
    async fn update_refuses_an_address_with_no_derivable_script() {
        let fake = Fake::default();
        let err = update_worker(
            &&fake,
            &test_manifest(),
            "https://brain.example.com",
            "tok",
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(
            matches!(err, ProvisionError::NotAWorkersDevAddress),
            "expected NotAWorkersDevAddress, got {err:?}"
        );
        assert!(
            fake.entries().is_empty(),
            "a refused update must not call Cloudflare at all: {:?}",
            fake.entries()
        );
    }

    #[tokio::test]
    async fn update_falls_back_when_bindings_absent() {
        // An older deployment whose settings don't expose the ids → find-or-create.
        let fake = Fake {
            script_bindings: vec![],
            existing_d1: Some("found-d1".into()),
            existing_kv: Some("found-kv".into()),
            existing_vectorize: true,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://x.acme.workers.dev",
            "tok",
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap();
        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let find = |ty: &str| bindings.iter().find(|b| b["type"] == ty).unwrap();
        assert_eq!(find("d1")["database_id"], "found-d1");
        assert_eq!(find("kv_namespace")["namespace_id"], "found-kv");
    }

    /// Counts the secret writes in a fake's log — a rotation is one PUT, and
    /// several of the tests below are about how many times it happened.
    fn secret_writes(fake: &Fake) -> Vec<String> {
        fake.entries()
            .into_iter()
            .filter(|l| l.starts_with("put_secret:"))
            .collect()
    }

    #[tokio::test]
    async fn rotation_writes_the_password_and_confirms_it() {
        let fake = Fake::default();
        let events = Mutex::new(Vec::new());
        rotate_secret(
            &&fake,
            "https://second-brain.acme.workers.dev",
            "new-pw-123456789",
            |e| events.lock().unwrap().push((e.step, e.status)),
        )
        .await
        .unwrap();

        assert_eq!(
            secret_writes(&fake),
            vec!["put_secret:second-brain:AUTH_TOKEN:new-pw-123456789".to_string()]
        );
        // Confirmed against the Worker, not just written. Success is the caller's
        // signal that the new password is safe to store locally.
        assert!(fake.entries().contains(&"auth_ok".to_string()));

        // The two things that can fail, reported as two steps, in order. The
        // rotation screen draws a row per step id and moves it on each status, so
        // this sequence is the screen: collapsing it back to one event leaves the
        // user watching static bullets for up to
        // `HEALTH_ATTEMPTS × HEALTH_WAIT`.
        let events = events.into_inner().unwrap();
        assert_eq!(
            events,
            vec![
                (Step::Secret, StepStatus::Running),
                (Step::Secret, StepStatus::Done),
                (Step::Confirm, StepStatus::Running),
                (Step::Confirm, StepStatus::Done),
            ]
        );
    }

    /// What actually crosses the IPC boundary. `installer/src/main.ts` keys the
    /// rotation checklist by these exact strings, and until now nothing asserted
    /// any of them — which is how a rotation shipped emitting `"finish"` at a
    /// screen listening for `"secret"`, `"confirm"` and `"local"`, leaving every
    /// row a static bullet for the whole run under copy reading "Leave this
    /// window open".
    ///
    /// Renaming a variant or dropping the `rename_all` is a silent break: Rust
    /// stays happy, the front end still compiles, and the only symptom is a
    /// progress screen that never moves.
    #[test]
    fn the_step_ids_on_the_wire_are_the_ones_the_screens_key_on() {
        assert_eq!(
            serde_json::to_value(StepEvent {
                step: Step::Secret,
                status: StepStatus::Running,
            })
            .unwrap(),
            serde_json::json!({ "step": "secret", "status": "running" }),
            "the whole event shape, field names included"
        );

        for (step, id) in [
            (Step::Space, "space"),
            (Step::Memory, "memory"),
            (Step::Recall, "recall"),
            (Step::Finish, "finish"),
            (Step::Secret, "secret"),
            (Step::Confirm, "confirm"),
            // Emitted by `commands::rotate_password`, not by this module — the
            // string still has to be right, and this is where the wire format is
            // pinned.
            (Step::Local, "local"),
        ] {
            let event = StepEvent {
                step,
                status: StepStatus::Done,
            };
            assert_eq!(
                serde_json::to_value(&event).unwrap()["step"],
                serde_json::json!(id),
                "{step:?} must reach the front end as {id:?}"
            );
        }

        for (status, id) in [
            (StepStatus::Running, "running"),
            (StepStatus::Done, "done"),
            (StepStatus::Error, "error"),
        ] {
            let event = StepEvent {
                step: Step::Secret,
                status,
            };
            assert_eq!(
                serde_json::to_value(&event).unwrap()["status"],
                serde_json::json!(id),
                "{status:?} must reach the front end as {id:?}"
            );
        }
    }

    /// A brain whose vector index is broken must still be rotatable.
    ///
    /// This is the unrecoverable one. `health_ok` requires `ok && vectorize.ok`,
    /// so against a degraded index the confirmation can *never* go green: the
    /// secret is written on the first attempt and accepted, the poll fails twelve
    /// times, `persist` never runs, and the keychain keeps the old password while
    /// the brain is already on the new one. Every "Try again" repeats exactly
    /// that, and nothing in the app can tell the user their password did change.
    ///
    /// So the gate asks the only question it needs answered — does the new
    /// password open the brain — and this fake answers the two questions
    /// differently to prove which one it asked.
    #[tokio::test]
    async fn a_rotation_completes_against_a_brain_whose_vector_index_is_unhealthy() {
        let fake = Fake {
            degraded_vector_index: true,
            ..Default::default()
        };
        rotate_secret(
            &&fake,
            "https://second-brain.acme.workers.dev",
            "new-pw-123456789",
            |_| {},
        )
        .await
        .expect("a broken vector index is not a wrong password");

        assert_eq!(
            *fake.probe_calls.lock().unwrap(),
            1,
            "the auth probe passed first time — there was nothing to retry"
        );
        assert!(
            fake.entries().contains(&"auth_ok".to_string()),
            "the gate must be the auth-only probe: {:?}",
            fake.entries()
        );
        assert!(
            !fake.entries().contains(&"health_ok".to_string()),
            "the full health check would never go green here: {:?}",
            fake.entries()
        );
    }

    /// The inversion guard. In `update_worker` a 401 during the health poll means
    /// the redeploy dropped the secret and is terminal; here it means the new
    /// secret has not reached the edge yet, which is the *normal* answer for the
    /// first seconds of a rotation.
    ///
    /// This test fails the moment someone "fixes" the two functions to agree.
    #[tokio::test]
    async fn rotation_retries_through_unauthorized_until_the_secret_propagates() {
        let fake = Fake {
            health_unauthorized: Mutex::new(3),
            ..Default::default()
        };
        rotate_secret(
            &&fake,
            "https://second-brain.acme.workers.dev",
            "new-pw-123456789",
            |_| {},
        )
        .await
        .expect("a 401 while the secret propagates is not a failed rotation");

        assert_eq!(*fake.probe_calls.lock().unwrap(), 4, "3 × 401, then green");
        // Waiting is what fixes a 401 here — re-writing the secret would be a
        // second write racing the first and would tell us nothing new.
        assert_eq!(secret_writes(&fake).len(), 1);
    }

    /// A rotation that never confirms fails, rather than waiting forever — but it
    /// still only ever wrote once, so the caller's "your new password may already
    /// be live" message stays true.
    #[tokio::test]
    async fn rotation_gives_up_after_health_attempts_and_writes_only_once() {
        let fake = Fake {
            health_unauthorized: Mutex::new(HEALTH_ATTEMPTS + 5),
            ..Default::default()
        };
        let events = Mutex::new(Vec::new());
        let err = rotate_secret(
            &&fake,
            "https://second-brain.acme.workers.dev",
            "new-pw-123456789",
            |e| events.lock().unwrap().push((e.step, e.status)),
        )
        .await
        .unwrap_err();

        assert!(
            matches!(err, ProvisionError::HealthCheckFailed),
            "expected HealthCheckFailed, got {err:?}"
        );
        assert_eq!(
            *fake.probe_calls.lock().unwrap(),
            HEALTH_ATTEMPTS,
            "every attempt is used, and no more"
        );
        assert_eq!(secret_writes(&fake).len(), 1, "one PUT, not one per poll");

        // The write succeeded and the confirmation did not, and the screen has to
        // show exactly that: it is the difference between "nothing happened" and
        // "your new password may already be live", which are opposite
        // instructions to the person reading them.
        let events = events.into_inner().unwrap();
        assert!(
            events.contains(&(Step::Secret, StepStatus::Done)),
            "the change did go out: {events:?}"
        );
        assert!(
            events.contains(&(Step::Confirm, StepStatus::Error)),
            "the confirmation is what failed: {events:?}"
        );
    }

    /// A brain on its own domain yields no script name, so there is nothing to
    /// write the secret to. The refusal has to come *before* the write: guessing
    /// at a name would set AUTH_TOKEN on some other Worker in the account.
    ///
    /// And before any progress is reported, which is the half the events are
    /// captured for. The documented property is that this is refused "without a
    /// half-started progress screen"; with the callback thrown away, moving the
    /// first emit above the refusal left this test green while the user got a
    /// checklist that starts, stops on a spinner and is then replaced by an error
    /// screen — the flicker that makes people believe something was written.
    #[tokio::test]
    async fn rotation_refuses_a_custom_domain_before_touching_the_password() {
        let fake = Fake::default();
        let events = Mutex::new(Vec::new());
        let err = rotate_secret(
            &&fake,
            "https://brain.example.com",
            "new-pw-123456789",
            |e| events.lock().unwrap().push((e.step, e.status)),
        )
        .await
        .unwrap_err();

        assert!(
            matches!(err, ProvisionError::NotAWorkersDevAddress),
            "expected NotAWorkersDevAddress, got {err:?}"
        );
        assert!(
            fake.entries().is_empty(),
            "a refused rotation must not call Cloudflare at all: {:?}",
            fake.entries()
        );
        let events = events.into_inner().unwrap();
        assert!(
            events.is_empty(),
            "a refusal must not start a progress screen it cannot finish: {events:?}"
        );
    }

    /// #257, applied to the password. The secret goes to the script named by the
    /// address the user is connected to, never to the bundled manifest's name —
    /// which here is `second-brain` and would be a different Worker entirely.
    ///
    /// Getting this wrong is worse than the update bug it mirrors: the real brain
    /// would keep the old password while the app reported a successful change,
    /// and an unrelated script would quietly gain an AUTH_TOKEN.
    #[tokio::test]
    async fn rotation_writes_to_the_script_named_by_the_address() {
        let fake = Fake::default();
        rotate_secret(
            &&fake,
            "https://my-brain.acme.workers.dev",
            "new-pw-123456789",
            |_| {},
        )
        .await
        .unwrap();

        assert_eq!(
            secret_writes(&fake),
            vec!["put_secret:my-brain:AUTH_TOKEN:new-pw-123456789".to_string()],
            "the manifest's script name must never be reached for"
        );
    }

    #[test]
    fn slugify_handles_awkward_names() {
        assert_eq!(slugify_subdomain("My Account"), "my-account");
        assert_eq!(
            slugify_subdomain("rahil@example.com's Account"),
            "rahil-example-com-s-account"
        );
        assert_eq!(slugify_subdomain("---"), "second-brain");
        assert_eq!(slugify_subdomain(""), "second-brain");
        assert!(slugify_subdomain(&"x".repeat(100)).len() <= 40);
    }
}
