//! Node.js bindings of the SQL database ([`Database`], a [`sql::Database`]),
//! opened over the attempt VM ([`open_on_vm`]) or over a JavaScript store
//! ([`open`], for tests and tools). A JavaScript store (`Store` in
//! `src/database.ts`) is called through one thread-safe function,
//! [`dispatcher`]: each such function is a separate queue with no order across
//! them, and one queue keeps requests in issue order, so a read sees the
//! writes before it. All databases of the process share one page cache
//! ([`page_cache`]) and, if configured, one object store ([`object_store`]).
//! A call runs on the JavaScript thread as far as it can ([`answer`]).
use crate::call::{Code, answer, coded, hand_over};
use crate::vm::{Vm, VmInner, WaitFailure, Waited};
use bytes::Bytes;
use futures::future::BoxFuture;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi::{JsValue, sys};
use napi_derive::napi;
use restate_sdk_shared_core::explicit_recovery::ExplicitRecoveryVM;
use restate_sdk_shared_core::sql::{self, Numeric, Value};
use restate_sdk_shared_core::state::{
    self, KvStore, ObjectStoreL1, PageCache, PageCacheConfig, StateOptions,
};
use restate_sdk_shared_core::{NotificationHandle, Value as VmValue};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Op {
    Get = 0,
    Set = 1,
    Clear = 2,
    Sync = 3,
    Keys = 4,
}

impl Op {
    fn from_code(code: u32) -> Option<Op> {
        [Op::Get, Op::Set, Op::Clear, Op::Sync, Op::Keys]
            .into_iter()
            .find(|op| *op as u32 == code)
    }

    fn method(self) -> &'static str {
        match self {
            Op::Get => "get",
            Op::Set => "set",
            Op::Clear => "clear",
            Op::Sync => "sync",
            Op::Keys => "keys",
        }
    }
}

/// A request, as the dispatcher's arguments: `(op, key, value)`.
type Args = FnArgs<(u32, String, Option<Buffer>)>;
/// What a request answers: a `get`'s value, the store's keys, or nothing.
type Reply = Option<Either<Uint8Array, Vec<String>>>;
type Dispatch = ThreadsafeFunction<Args, Promise<Reply>, Args, Status, false, true>;

/// The one queue for every request to `store`: a function on the JavaScript
/// thread that calls the requested store method with the store as `this`. A
/// failed write cannot fail its caller, which has moved on, so the next
/// `sync`, and every one after it, rejects with its error.
fn dispatcher(env: &Env, store: Object) -> Result<Dispatch> {
    let failure = RefCell::new(None::<Error>);
    let dispatch = env.create_function_from_closure::<Args, _, _>("dispatch", move |ctx| {
        let store: Object = ctx.this()?;
        let code: u32 = ctx.get(0)?;
        let op = Op::from_code(code)
            .ok_or_else(|| Error::from_reason(format!("unknown store operation {code}")))?;
        let arg = |index: usize| ctx.get::<Unknown>(index).map(|value| value.raw());
        let args = match op {
            Op::Set => vec![arg(1)?, arg(2)?],
            Op::Get | Op::Clear => vec![arg(1)?],
            Op::Sync | Op::Keys => vec![],
        };
        if op == Op::Sync
            && let Some(error) = &*failure.borrow()
        {
            return Err(error.try_clone()?);
        }
        let result = call(&store, op.method(), &args);
        if op == Op::Set || op == Op::Clear {
            if let Err(error) = result {
                failure.borrow_mut().get_or_insert(error);
            }
            return unsafe { <()>::to_napi_value(ctx.env.raw(), ()) };
        }
        // `Promise.resolve(result)`: a method may answer a value or a promise.
        let promise: Object = ctx
            .env
            .get_global()?
            .get_named_property_unchecked("Promise")?;
        call(&promise, "resolve", &[result?])
    })?;
    // Typed as the queue calls it: each method it awaits answers a promise.
    let dispatch =
        unsafe { Function::<Args, Promise<Reply>>::from_napi_value(env.raw(), dispatch.raw()) }?;
    dispatch
        .bind(store)?
        .build_threadsafe_function()
        .callee_handled::<false>()
        .weak::<true>()
        .build()
}

/// `object[name](...args)`, with the object as `this`; a throw is its error.
fn call(object: &Object, name: &str, args: &[sys::napi_value]) -> Result<sys::napi_value> {
    let method: Unknown = object.get_named_property(name)?;
    let env = object.value().env;
    let mut result = std::ptr::null_mut();
    napi::check_pending_exception!(env, unsafe {
        sys::napi_call_function(
            env,
            object.raw(),
            method.raw(),
            args.len(),
            args.as_ptr(),
            &mut result,
        )
    })?;
    Ok(result)
}

struct JsQueue {
    dispatch: Dispatch,
    lists_keys: bool,
}

fn io_error(error: impl std::fmt::Display) -> io::Error {
    io::Error::other(error.to_string())
}

impl JsQueue {
    /// A request that answers: a read, a sync, or the keys.
    async fn request(&self, op: Op, key: &str) -> io::Result<Reply> {
        let promise = self
            .dispatch
            .call_async_catch((op as u32, key.to_owned(), None).into())
            .await
            .map_err(io_error)?;
        promise.await.map_err(io_error)
    }

    /// Queue a write: a `set`, or a `clear` when `value` is `None`.
    fn queue(&self, key: &str, value: Option<Bytes>) -> io::Result<()> {
        let (op, value) = match value {
            Some(value) => (Op::Set, Some(Buffer::from(value.to_vec()))),
            None => (Op::Clear, None),
        };
        match self.dispatch.call(
            (op as u32, key.to_owned(), value).into(),
            ThreadsafeFunctionCallMode::NonBlocking,
        ) {
            Status::Ok => Ok(()),
            status => Err(io_error(format!("store call failed: {status}"))),
        }
    }
}

fn unexpected(op: Op) -> io::Error {
    io_error(format!(
        "the store's {} answered with the wrong type",
        op.method()
    ))
}

impl KvStore for JsQueue {
    fn get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, io::Result<Option<Bytes>>> {
        Box::pin(async move {
            match self.request(Op::Get, key).await? {
                None => Ok(None),
                Some(Either::A(value)) => Ok(Some(Bytes::copy_from_slice(&value))),
                Some(Either::B(_)) => Err(unexpected(Op::Get)),
            }
        })
    }

    fn put(&self, key: &str, value: Bytes) -> io::Result<()> {
        self.queue(key, Some(value))
    }

    fn delete(&self, key: &str) -> io::Result<()> {
        self.queue(key, None)
    }

    fn sync(&self) -> BoxFuture<'_, io::Result<()>> {
        Box::pin(async { self.request(Op::Sync, "").await.map(drop) })
    }

    fn keys(&self) -> BoxFuture<'_, io::Result<Vec<String>>> {
        Box::pin(async move {
            if !self.lists_keys {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "the store has no keys",
                ));
            }
            match self.request(Op::Keys, "").await? {
                Some(Either::B(keys)) => Ok(keys),
                _ => Err(unexpected(Op::Keys)),
            }
        })
    }
}

type CoreVm = restate_sdk_shared_core::explicit_recovery::CoreExplicitRecoveryVM;
type VmResult = std::result::Result<NotificationHandle, restate_sdk_shared_core::Error>;
type Acked = futures::channel::oneshot::Receiver<Waited>;

/// The error text of a wait that failed because the attempt is over.
/// JavaScript tells it by the code [`Code::AttemptOver`], not by this text.
const ATTEMPT_OVER: &str = "restate-sessions: the attempt is over";

/// The state key a sync clears with an ack, under the prefix tooling hides.
const SYNC_KEY: &str = "v22/sync";
/// The name the listing of the keys is given, under the same prefix.
const KEYS_NAME: &str = "v22/keys";

/// The store of a session database over the attempt VM: reads, writes, the
/// key listing and acks are VM commands awaited here in Rust. JavaScript is
/// called at one point, through the store `sync`: the `withCommit` work (the
/// outbox in `src/session.ts`), between the head write and the wait for its ack.
struct VmStore {
    vm: Arc<Mutex<VmInner>>,
    /// The commit hook: the store `sync`, on the JavaScript thread.
    dispatch: Dispatch,
    /// A database beside the object database, with keys named apart.
    name: Option<String>,
    reader: bool,
    /// The writes issued, and how many of them an ack covers.
    issued: AtomicU64,
    synced: AtomicU64,
    /// Whether the commit in flight has `withCommit` work, as `Database::commit`
    /// was told. Without work, the hop to JavaScript is skipped.
    hook: AtomicBool,
    /// A wait failed, or a command was refused as it was issued, because the
    /// attempt is over, and no failed call reported it yet: the next failing
    /// call gets [`Code::AttemptOver`].
    over: AtomicBool,
}

impl VmStore {
    /// The object state key of the database `key` (see `beside` in `src/session.ts`).
    fn key(&self, key: &str) -> String {
        match &self.name {
            None => key.to_owned(),
            Some(name) => {
                let at = key.find('/').map_or(0, |at| at + 1);
                format!("{}db/{name}/{}", &key[..at], &key[at..])
            }
        }
    }

    /// Undoes [`Self::key`]; `None` for a key of another database.
    fn unbeside(&self, key: &str) -> Option<String> {
        let Some(name) = &self.name else {
            return Some(key.to_owned());
        };
        let at = key.find('/').map_or(0, |at| at + 1);
        let prefix = format!("db/{name}/");
        key[at..]
            .strip_prefix(&prefix)
            .map(|rest| format!("{}{rest}", &key[..at]))
    }

    /// Issue a command and wait for its notification ([`Vm::issue_and_wait`]).
    async fn wait(&self, act: impl FnOnce(&mut CoreVm) -> VmResult) -> io::Result<VmValue> {
        let receiver = Vm::issue_and_wait(&self.vm, act).map_err(|e| self.refused(e))?;
        self.waited(receiver.await)
    }

    /// The value of a wait, or its failure. Notes a failure at the end of the attempt.
    fn waited(
        &self,
        waited: std::result::Result<Waited, futures::channel::oneshot::Canceled>,
    ) -> io::Result<VmValue> {
        match waited {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(WaitFailure::Over)) => {
                self.over.store(true, Ordering::SeqCst);
                Err(io_error(ATTEMPT_OVER))
            }
            Ok(Err(WaitFailure::Failed(error))) => Err(io_error(error)),
            Err(_) => Err(io_error("the attempt ended")),
        }
    }

    /// A command the VM refused as it was issued. A VM that was shut down
    /// refuses every command: noted as the end of the attempt, as a wait it cut.
    fn refused(&self, error: restate_sdk_shared_core::Error) -> io::Error {
        if error.is_suspended_error() {
            self.over.store(true, Ordering::SeqCst);
        }
        io_error(error)
    }

    /// Issue a write with no ack ([`Vm::issue_and_discard`]); its count, for the covering sync.
    fn write(&self, act: impl FnOnce(&mut CoreVm) -> VmResult) -> io::Result<u64> {
        self.writable()?;
        Vm::issue_and_discard(&self.vm, act).map_err(|e| self.refused(e))?;
        Ok(self.issued.fetch_add(1, Ordering::SeqCst) + 1)
    }

    /// Issue a write that asks for an ack: its count, and the ack to await.
    fn write_acked(&self, act: impl FnOnce(&mut CoreVm) -> VmResult) -> io::Result<(u64, Acked)> {
        self.writable()?;
        let receiver = Vm::issue_and_wait(&self.vm, act).map_err(|e| self.refused(e))?;
        Ok((self.issued.fetch_add(1, Ordering::SeqCst) + 1, receiver))
    }

    fn writable(&self) -> io::Result<()> {
        match self.reader {
            true => Err(io_error("a view writes no state")),
            false => Ok(()),
        }
    }

    /// Wait for the ack of write `issued`, which Restate sends after every earlier write is stored.
    async fn stored(&self, issued: u64, acked: Acked) -> io::Result<()> {
        self.waited(acked.await)?;
        self.synced.fetch_max(issued, Ordering::SeqCst);
        Ok(())
    }

    /// The `withCommit` work, run on JavaScript before the commit waits for its ack.
    async fn committing(&self) -> io::Result<()> {
        if !self.hook.load(Ordering::SeqCst) {
            return Ok(());
        }
        let promise = self
            .dispatch
            .call_async_catch((Op::Sync as u32, String::new(), None).into())
            .await
            .map_err(io_error)?;
        promise.await.map_err(io_error).map(drop)
    }
}

impl KvStore for VmStore {
    fn get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, io::Result<Option<Bytes>>> {
        Box::pin(async move {
            let key = self.key(key);
            match self
                .wait(|vm| vm.cmd_state_get(key.clone(), Some(key)))
                .await?
            {
                VmValue::Success(value) => Ok(Some(value)),
                VmValue::Void => Ok(None),
                VmValue::Failure(failure) => Err(io_error(failure.message)),
                _ => Err(io_error("the state read answered with the wrong type")),
            }
        })
    }

    fn put(&self, key: &str, value: Bytes) -> io::Result<()> {
        let key = self.key(key);
        self.write(|vm| vm.cmd_state_set(key.clone(), value, Some(key), false))
            .map(drop)
    }

    fn delete(&self, key: &str) -> io::Result<()> {
        let key = self.key(key);
        self.write(|vm| vm.cmd_state_clear(key.clone(), Some(key), false))
            .map(drop)
    }

    /// The head of a flush, written and synced in one: its ack covers the earlier writes.
    fn put_and_sync<'a>(&'a self, key: &'a str, value: Bytes) -> BoxFuture<'a, io::Result<()>> {
        let named = self.key(key);
        // Issued now, as a put is.
        let written =
            self.write_acked(|vm| vm.cmd_state_set(named.clone(), value, Some(named), true));
        Box::pin(async move {
            let (issued, acked) = written?;
            self.committing().await?;
            self.stored(issued, acked).await
        })
    }

    fn sync(&self) -> BoxFuture<'_, io::Result<()>> {
        Box::pin(async move {
            if self.reader {
                // A view wrote nothing to sync.
                return Ok(());
            }
            if self.synced.load(Ordering::SeqCst) == self.issued.load(Ordering::SeqCst) {
                // Nothing new to store: only what the commit itself makes.
                return self.committing().await;
            }
            let key = self.key(SYNC_KEY);
            let (issued, acked) =
                self.write_acked(|vm| vm.cmd_state_clear(key.clone(), Some(key), true))?;
            self.committing().await?;
            self.stored(issued, acked).await
        })
    }

    fn keys(&self) -> BoxFuture<'_, io::Result<Vec<String>>> {
        Box::pin(async move {
            if self.reader {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "a view lists no keys",
                ));
            }
            // Named under the state format's prefix, which tooling hides.
            let keys = match self
                .wait(|vm| vm.cmd_state_get_keys(Some(KEYS_NAME.to_owned())))
                .await?
            {
                VmValue::StateKeys(keys) => keys,
                _ => {
                    return Err(io_error(
                        "the listing of the keys answered with the wrong type",
                    ));
                }
            };
            Ok(keys.iter().filter_map(|key| self.unbeside(key)).collect())
        })
    }
}

type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// A database failure for JavaScript, told apart by its code:
/// [`Code::Refused`] for one a retry would repeat ([`sql::Refused`]), which
/// may have ended the session; [`Code::AttemptOver`] for the first failure
/// after a store wait failed at the end of the attempt, unless `db` is usable.
fn failure(error: BoxError, store: Option<&VmStore>, db: Option<&sql::Database>) -> Error<Code> {
    let over = store.is_some_and(|store| store.over.swap(false, Ordering::SeqCst));
    let code = if error.is::<sql::Refused>() {
        Code::Refused
    } else if over && db.is_none_or(|db| !db.is_usable()) {
        Code::AttemptOver
    } else {
        Code::Status(Status::GenericFailure)
    };
    Error::new(code, error.to_string())
}

/// Sets the store hook back to `true` when dropped: when the commit ends,
/// however it ends, even if the call panics or never runs.
struct HookReset(Option<Arc<VmStore>>);

impl Drop for HookReset {
    fn drop(&mut self) {
        if let Some(store) = &self.0 {
            store.hook.store(true, Ordering::SeqCst);
        }
    }
}

/// One session of a namespace database. A commit is durable when its call resolves.
#[napi]
pub struct Database(Arc<Session>);

/// A session and its VM store, if any, behind one `Arc` that a call clones once.
struct Session {
    db: sql::Database,
    vm_store: Option<Arc<VmStore>>,
}

impl Session {
    fn failure(&self, error: BoxError) -> Error<Code> {
        failure(error, self.vm_store.as_deref(), Some(&self.db))
    }
}

/// The process page cache: 256 MiB of memory and 1 GiB of disk (a temporary
/// file, or `RESTATE_SQL_CACHE_FILE`), sized by `RESTATE_SQL_CACHE_MEMORY` and
/// `RESTATE_SQL_CACHE_DISK`. The memory budget also bounds namespace states and
/// parked engines. `RESTATE_SQL_CACHE=off` (`0`, `false`, `no`) disables it.
/// An invalid size fails every open: the process serves, invocations retry.
async fn page_cache() -> io::Result<Option<PageCache>> {
    static CACHE: futures::lock::Mutex<Option<Option<PageCache>>> = futures::lock::Mutex::new(None);
    let mut cache = CACHE.lock().await;
    if let Some(cache) = &*cache {
        return Ok(cache.clone());
    }
    let opened = match cache_config()? {
        Some(config) => Some(PageCache::open(config).await?),
        None => None,
    };
    Ok(cache.insert(opened).clone())
}

/// The page cache configuration from the environment; `None` when it is off.
fn cache_config() -> io::Result<Option<PageCacheConfig>> {
    let off = var("RESTATE_SQL_CACHE").map(|v| v.to_ascii_lowercase());
    if matches!(off.as_deref(), Some("off" | "0" | "false" | "no")) {
        return Ok(None);
    }
    Ok(Some(PageCacheConfig {
        file: std::env::var_os("RESTATE_SQL_CACHE_FILE").map(std::path::PathBuf::from),
        ..PageCacheConfig::sized(
            size("RESTATE_SQL_CACHE_MEMORY")?.unwrap_or(256 << 20),
            size("RESTATE_SQL_CACHE_DISK")?.unwrap_or(1 << 30),
        )
    }))
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// The size in variable `name`: bytes, or with KiB, MiB or GiB ([`state::parse_size`]).
fn size(name: &str) -> io::Result<Option<usize>> {
    let Some(value) = var(name) else {
        return Ok(None);
    };
    match state::parse_size(&value) {
        Some(size) => Ok(Some(size)),
        None => Err(io::Error::other(format!(
            "{name}={value}: not a size (bytes, or with KiB, MiB or GiB)"
        ))),
    }
}

/// Shared-core defaults with [`StateOptions::l0_bytes`] from
/// `RESTATE_SQL_L0_BYTES` (read once, 4 MiB by default): packs stay in the
/// object state (L0) until they hold this many bytes, then the next checkpoint
/// moves them to the object store (if any). `0` sends every pack there. Each
/// pack name records its tier, so the value may differ between processes.
/// Packs never move back. An invalid size fails every open.
fn state_options() -> io::Result<StateOptions> {
    static L0_BYTES: std::sync::Mutex<Option<u64>> = std::sync::Mutex::new(None);
    let mut l0 = L0_BYTES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let defaults = StateOptions::default();
    let l0_bytes = match *l0 {
        Some(bytes) => bytes,
        None => {
            let set = size("RESTATE_SQL_L0_BYTES")?;
            *l0.insert(set.map_or(defaults.l0_bytes, |bytes| bytes as u64))
        }
    };
    Ok(StateOptions {
        l0_bytes,
        ..defaults
    })
}

/// The object store named by `RESTATE_SQL_OBJECT_STORE`
/// ([`ObjectStoreL1::from_env`]), made once and shared with its HTTP client;
/// `None` without one. An invalid value fails every open.
fn object_store() -> io::Result<Option<ObjectStoreL1>> {
    static L1: std::sync::Mutex<Option<Option<ObjectStoreL1>>> = std::sync::Mutex::new(None);
    let mut l1 = L1.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(l1) = &*l1 {
        return Ok(l1.clone());
    }
    Ok(l1.insert(ObjectStoreL1::from_env()?).clone())
}

/// Open over the attempt VM ([`VmStore`]); `store` is called only through its
/// `sync` at a commit. `name` names a database beside the object database.
#[napi]
pub(crate) fn open_on_vm<'env>(
    env: &'env Env,
    namespace: String,
    store: Object<'env>,
    vm: &Vm,
    name: Option<String>,
    reader: bool,
) -> Result<PromiseRaw<'env, Database>, Code> {
    let store = Arc::new(VmStore {
        vm: vm.inner(),
        dispatch: dispatcher(env, store).map_err(coded)?,
        name,
        reader,
        issued: AtomicU64::new(0),
        synced: AtomicU64::new(0),
        hook: AtomicBool::new(true),
        over: AtomicBool::new(false),
    });
    open_with(env, namespace, store.clone(), Some(store), reader)
}

/// Open over a JavaScript `store`. See [`sql::Open::reader`] for `reader`.
#[napi]
pub(crate) fn open<'env>(
    env: &'env Env,
    namespace: String,
    store: Object<'env>,
    reader: bool,
) -> Result<PromiseRaw<'env, Database>, Code> {
    let lists_keys = (store.get_named_property::<Unknown>("keys"))
        .and_then(|keys| keys.get_type())
        .map_err(coded)?
        == ValueType::Function;
    let dispatch = dispatcher(env, store).map_err(coded)?;
    let store = Arc::new(JsQueue {
        dispatch,
        lists_keys,
    });
    open_with(env, namespace, store, None, reader)
}

/// Open over `store`, with the process page cache and object store.
fn open_with<'env>(
    env: &'env Env,
    namespace: String,
    store: Arc<dyn KvStore + Send + Sync>,
    vm_store: Option<Arc<VmStore>>,
    reader: bool,
) -> Result<PromiseRaw<'env, Database>, Code> {
    hand_over(env, async move {
        let fail = |error: BoxError| failure(error, vm_store.as_deref(), None);
        let mut open =
            sql::Database::open(store).options(state_options().map_err(|e| fail(e.into()))?);
        if let Some(cache) = page_cache().await.map_err(|e| fail(e.into()))? {
            open = open.cached(&cache, &namespace);
        }
        if let Some(l1) = object_store().map_err(|e| fail(e.into()))? {
            open = open.checkpoints(Arc::new(l1.blobs(&namespace)));
        }
        if reader {
            open = open.reader();
        }
        let db = open.await.map_err(fail)?;
        Ok(Database(Arc::new(Session { db, vm_store })))
    })
}

#[napi]
impl Database {
    /// Run SQL (parameters bind to a single statement) and return the rows of the
    /// last statement. A commit is durable when this resolves.
    #[napi]
    pub fn query_columns<'env>(
        &self,
        env: &'env Env,
        sql: String,
        params: Option<Vec<SqlValue>>,
    ) -> Result<Either<QueryResult, PromiseRaw<'env, QueryResult>>, Code> {
        let session = self.0.clone();
        answer(env, async move { rows_of(&session, &sql, params).await })
    }

    /// [`Self::query_columns`] after the statements in `before`, each run as a
    /// separate call would run it, in one addon call. The first failure ends it.
    #[napi]
    pub fn query_columns_after<'env>(
        &self,
        env: &'env Env,
        before: Vec<String>,
        sql: String,
        params: Option<Vec<SqlValue>>,
    ) -> Result<Either<QueryResult, PromiseRaw<'env, QueryResult>>, Code> {
        let session = self.0.clone();
        answer(env, async move {
            for statement in &before {
                (session.db.query_columns(statement, None).await)
                    .map_err(|e| session.failure(e))?;
            }
            rows_of(&session, &sql, params).await
        })
    }

    #[napi]
    pub fn begin<'env>(&self, env: &'env Env) -> Result<Either<(), PromiseRaw<'env, ()>>, Code> {
        let session = self.0.clone();
        answer(env, async move {
            session.db.begin().await.map_err(|e| session.failure(e))
        })
    }

    /// On the VM, `with_commit` says whether there is `withCommit` work; without
    /// it, the commit does not call JavaScript.
    #[napi]
    pub fn commit<'env>(
        &self,
        env: &'env Env,
        records: HashMap<String, Buffer>,
        with_commit: bool,
    ) -> Result<Either<(), PromiseRaw<'env, ()>>, Code> {
        let records: Vec<_> = (records.into_iter())
            .map(|(name, value)| (name, Bytes::copy_from_slice(&value)))
            .collect();
        let session = self.0.clone();
        let vm_store = session.vm_store.clone();
        if let Some(store) = &vm_store {
            store.hook.store(with_commit, Ordering::SeqCst);
        }
        let reset = HookReset(vm_store);
        answer(env, async move {
            let _reset = reset;
            session
                .db
                .commit(records)
                .await
                .map_err(|e| session.failure(e))
        })
    }

    #[napi]
    pub fn rollback<'env>(&self, env: &'env Env) -> Result<Either<(), PromiseRaw<'env, ()>>, Code> {
        let session = self.0.clone();
        answer(env, async move {
            session.db.rollback().await.map_err(|e| session.failure(e))
        })
    }

    #[napi]
    pub fn is_usable(&self) -> bool {
        self.0.db.is_usable()
    }

    #[napi]
    pub fn record<'env>(
        &self,
        env: &'env Env,
        name: String,
    ) -> Result<Either<Buffer, PromiseRaw<'env, Buffer>>, Code> {
        let session = self.0.clone();
        answer(env, async move {
            let value = session
                .db
                .record(&name)
                .await
                .map_err(|e| session.failure(e))?;
            Ok(Buffer::from(value.to_vec()))
        })
    }

    #[napi]
    pub fn save<'env>(&self, env: &'env Env) -> Result<Either<(), PromiseRaw<'env, ()>>, Code> {
        let session = self.0.clone();
        answer(env, async move {
            session.db.save().await.map_err(|e| session.failure(e))
        })
    }

    #[napi]
    pub async fn close(&self) {
        self.0.db.close().await
    }
}

/// Run `sql` on `session`: its rows with their column names.
async fn rows_of(
    session: &Session,
    sql: &str,
    params: Option<Vec<SqlValue>>,
) -> Result<QueryResult, Code> {
    let params = params.map(|params| params.into_iter().map(|p| p.0).collect());
    let (columns, rows) =
        (session.db.query_columns(sql, params).await).map_err(|e| session.failure(e))?;
    Ok(QueryResult {
        columns,
        rows: rows
            .into_iter()
            .map(|row| row.into_iter().map(SqlValue).collect())
            .collect(),
    })
}

/// Rows with the column names of their statement.
#[napi(object)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<SqlValue>>,
}

/// An SQL value: `null`, a number (an integer is stored as INTEGER), a bigint,
/// a string, a `Uint8Array` (BLOB), or a boolean (0 or 1).
pub struct SqlValue(Value);

impl TypeName for SqlValue {
    fn type_name() -> &'static str {
        "SqlValue"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ValidateNapiValue for SqlValue {}

impl FromNapiValue for SqlValue {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        let unknown = unsafe { Unknown::from_napi_value(env, value)? };
        let value = match unknown.get_type()? {
            ValueType::Null | ValueType::Undefined => Value::Null,
            ValueType::Boolean => {
                Value::from_i64(i64::from(unsafe { bool::from_napi_value(env, value)? }))
            }
            ValueType::Number => {
                let number = unsafe { f64::from_napi_value(env, value)? };
                if number.fract() == 0.0 && number.abs() < 9.2e18 {
                    Value::from_i64(number as i64)
                } else {
                    Value::from_f64(number)
                }
            }
            ValueType::BigInt => {
                let (number, lossless) = unsafe { BigInt::from_napi_value(env, value)? }.get_i64();
                if !lossless {
                    return Err(Error::from_reason("a bigint parameter exceeds 64 bits"));
                }
                Value::from_i64(number)
            }
            ValueType::String => Value::build_text(unsafe { String::from_napi_value(env, value)? }),
            ValueType::Object => {
                let bytes = unsafe { Uint8Array::from_napi_value(env, value)? };
                Value::from_slice(&bytes).map_err(|e| Error::from_reason(e.to_string()))?
            }
            other => {
                return Err(Error::from_reason(format!(
                    "unsupported SQL value: {other}"
                )));
            }
        };
        Ok(SqlValue(value))
    }
}

impl ToNapiValue for SqlValue {
    unsafe fn to_napi_value(env: sys::napi_env, value: Self) -> Result<sys::napi_value> {
        const SAFE: i64 = (1 << 53) - 1;
        unsafe {
            match value.0 {
                Value::Null => Null::to_napi_value(env, Null),
                Value::Numeric(Numeric::Integer(i)) if (-SAFE..=SAFE).contains(&i) => {
                    f64::to_napi_value(env, i as f64)
                }
                Value::Numeric(Numeric::Integer(i)) => i64n::to_napi_value(env, i64n(i)),
                Value::Numeric(Numeric::Float(f)) => f64::to_napi_value(env, f64::from(f)),
                Value::Text(text) => <&str>::to_napi_value(env, text.as_str()),
                Value::Blob(blob) => Buffer::to_napi_value(env, Buffer::from(blob.to_vec())),
            }
        }
    }
}
