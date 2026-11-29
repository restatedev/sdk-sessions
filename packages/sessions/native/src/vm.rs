//! The VM of a session object attempt: the shared-core
//! [`CoreExplicitRecoveryVM`]. How an attempt uses it: see `src/driver.ts`.
//! The database store awaits its own handles here in Rust
//! ([`Vm::issue_and_wait`]), so its reads, acked writes and key listing never
//! reach JavaScript. Every other notification is queued for JavaScript.
//!
//! The VM is [`Send`] but not `Sync`, so it lives behind a [`Mutex`]. Two
//! threads use it: the JavaScript thread ticks it, and the runtime thread runs
//! database calls that wait for the store (`call::hand_over`). Such a call then
//! asks JavaScript to tick ([`Vm::set_scheduler`]).
use crate::call::Code;
use bytes::Bytes;
use futures::channel::oneshot;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use restate_sdk_shared_core::explicit_recovery::{
    AttemptState, CoreExplicitRecoveryVM, ExplicitRecoveryVM, Notification,
    request_response_unsupported,
};
use restate_sdk_shared_core::{
    Error, Header, NonEmptyValue, NotificationHandle, Target, TerminalFailure, Value,
};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

/// A header of the request, or of a call: `{ key, value }`.
#[napi(object)]
pub struct VmHeader {
    pub key: String,
    pub value: String,
}

impl From<&Header> for VmHeader {
    fn from(header: &Header) -> Self {
        VmHeader {
            key: header.key.to_string(),
            value: header.value.to_string(),
        }
    }
}

impl From<VmHeader> for Header {
    fn from(header: VmHeader) -> Self {
        Header {
            key: header.key.into(),
            value: header.value.into(),
        }
    }
}

/// A terminal failure: what a handler throws, and what a failed action completes with.
#[napi(object)]
pub struct VmFailure {
    pub code: u32,
    pub message: String,
    pub metadata: Vec<VmHeader>,
}

impl From<TerminalFailure> for VmFailure {
    fn from(failure: TerminalFailure) -> Self {
        VmFailure {
            code: failure.code as u32,
            message: failure.message,
            metadata: failure
                .metadata
                .into_iter()
                .map(|(key, value)| VmHeader { key, value })
                .collect(),
        }
    }
}

impl From<VmFailure> for TerminalFailure {
    fn from(failure: VmFailure) -> Self {
        TerminalFailure {
            code: failure.code as u16,
            message: failure.message,
            metadata: failure
                .metadata
                .into_iter()
                .map(|header| (header.key, header.value))
                .collect(),
        }
    }
}

/// The response's head: the status and headers to write before the body.
#[napi(object)]
pub struct VmResponseHead {
    pub status_code: u32,
    pub headers: Vec<VmHeader>,
}

/// The invocation's input, once the VM is ready to execute.
#[napi(object)]
pub struct VmInput {
    pub invocation_id: String,
    pub key: String,
    pub headers: Vec<VmHeader>,
    pub input: Buffer,
    pub scope: Option<String>,
    pub limit_key: Option<String>,
    pub idempotency_key: Option<String>,
}

/// The handles of a call: its invocation id, and its result.
#[napi(object)]
pub struct VmCallHandle {
    pub invocation_id: u32,
    pub result: u32,
}

/// A ready result for JavaScript. `kind` says which field holds it.
#[napi(object)]
pub struct VmNotification {
    pub handle: u32,
    pub kind: String,
    pub bytes: Option<Buffer>,
    pub failure: Option<VmFailure>,
    pub keys: Option<Vec<String>>,
    pub id: Option<String>,
}

fn notification_to_js(handle: u32, value: Value) -> VmNotification {
    let mut js = VmNotification {
        handle,
        kind: String::new(),
        bytes: None,
        failure: None,
        keys: None,
        id: None,
    };
    match value {
        Value::Void => js.kind = "void".to_owned(),
        Value::Success(bytes) => {
            js.kind = "success".to_owned();
            js.bytes = Some(bytes.to_vec().into());
        }
        Value::Failure(failure) => {
            js.kind = "failure".to_owned();
            js.failure = Some(failure.into());
        }
        Value::StateKeys(keys) => {
            js.kind = "stateKeys".to_owned();
            js.keys = Some(keys);
        }
        Value::InvocationId(id) => {
            js.kind = "invocationId".to_owned();
            js.id = Some(id);
        }
    }
    js
}

/// Asks JavaScript for one tick.
pub(crate) type Scheduler = ThreadsafeFunction<(), (), (), Status, false, true>;

/// Why a wait of the database's store failed.
pub(crate) enum WaitFailure {
    /// The attempt is over, and nothing will answer.
    Over,
    /// The attempt failed with this.
    Failed(Error),
}

pub(crate) type Waited = std::result::Result<Value, WaitFailure>;

pub(crate) type RustWaiter = oneshot::Sender<Waited>;

/// The VM, the handles Rust waits for, and the notifications queued for JavaScript.
pub(crate) struct VmInner {
    pub(crate) vm: CoreExplicitRecoveryVM,
    rust_waiters: HashMap<NotificationHandle, RustWaiter>,
    discarded: HashSet<NotificationHandle>,
    for_js: VecDeque<Notification>,
    scheduler: Option<Arc<Scheduler>>,
    asked_to_tick: bool,
}

impl VmInner {
    /// Hand ready notifications to their Rust waiters and queue the rest for
    /// JavaScript. Once the attempt closes with an error, every waiter fails.
    fn route(&mut self) -> std::result::Result<(), Error> {
        loop {
            match self.vm.take_next_notification() {
                Ok(Some(notification)) => match self.rust_waiters.remove(&notification.handle) {
                    Some(waiter) => {
                        let _ = waiter.send(Ok(notification.value));
                    }
                    None => {
                        if !self.discarded.remove(&notification.handle) {
                            self.for_js.push_back(notification);
                        }
                    }
                },
                Ok(None) => return Ok(()),
                Err(error) => {
                    // `Over` for a shutdown, else the error, as in the driver: so a commit
                    // that a shutdown interrupts is not taken for a handler error.
                    let suspended = error.is_suspended_error();
                    for (_, waiter) in self.rust_waiters.drain() {
                        let _ = waiter.send(Err(match suspended {
                            true => WaitFailure::Over,
                            false => WaitFailure::Failed(error.clone()),
                        }));
                    }
                    return Err(error);
                }
            }
        }
    }
}

/// Verifies the Restate request signature, which the SDK checks in the handler
/// that `src/endpoint.ts` routes around.
#[napi]
pub struct Identity(restate_sdk_shared_core::IdentityVerifier);

#[napi]
impl Identity {
    /// The v1 public keys a deployment accepts (`publickeyv1_…`).
    #[napi(constructor)]
    pub fn new(keys: Vec<String>) -> Result<Self> {
        let borrowed: Vec<&str> = keys.iter().map(String::as_str).collect();
        restate_sdk_shared_core::IdentityVerifier::new(&borrowed)
            .map(Self)
            .map_err(|error| napi::Error::new(Status::InvalidArg, error.to_string()))
    }

    /// `None` if `headers` carry a signature of `path` by one of the keys, else why not.
    #[napi]
    pub fn verify(&self, path: String, headers: Vec<VmHeader>) -> Option<String> {
        let headers: Vec<(String, String)> = headers
            .into_iter()
            .map(|header| (header.key, header.value))
            .collect();
        self.0
            .verify_identity(&headers, &path)
            .err()
            .map(|error| error.to_string())
    }
}

/// The attempt's state machine, shared by JavaScript and the database's store.
#[napi]
pub struct Vm(pub(crate) Arc<Mutex<VmInner>>);

/// A VM error for JavaScript. A shutdown has the code [`Code::ShutDown`].
fn vm_error(error: Error) -> Error_ {
    match error.is_suspended_error() {
        true => Error_::new(Code::ShutDown, error.to_string()),
        false => Error_::new(Code::Status(Status::GenericFailure), error.to_string()),
    }
}

/// The napi error type with this addon's codes, named so that `Error` is the shared-core one.
type Error_ = napi::Error<Code>;

fn target(
    service: String,
    handler: String,
    key: Option<String>,
    idempotency_key: Option<String>,
    headers: Option<Vec<VmHeader>>,
) -> Target {
    Target {
        service,
        handler,
        key,
        idempotency_key,
        scope: None,
        limit_key: None,
        headers: headers
            .unwrap_or_default()
            .into_iter()
            .map(Into::into)
            .collect(),
    }
}

/// The lock of a VM: taken briefly, never held across an await.
pub(crate) fn lock(inner: &Arc<Mutex<VmInner>>) -> MutexGuard<'_, VmInner> {
    inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Vm {
    fn lock(&self) -> MutexGuard<'_, VmInner> {
        lock(&self.0)
    }

    /// The VM the database's store acts on.
    pub(crate) fn inner(&self) -> Arc<Mutex<VmInner>> {
        self.0.clone()
    }

    /// Ask JavaScript to tick, with the lock released.
    fn schedule(scheduler: Option<Arc<Scheduler>>) {
        if let Some(scheduler) = scheduler {
            scheduler.call((), ThreadsafeFunctionCallMode::NonBlocking);
        }
    }

    /// The scheduler to call, unless a tick is already requested: a commit's
    /// writes would otherwise wake the JavaScript thread once each.
    fn wanted(vm: &mut VmInner) -> Option<Arc<Scheduler>> {
        if vm.asked_to_tick {
            return None;
        }
        vm.asked_to_tick = true;
        vm.scheduler.clone()
    }

    /// Issue a command with `act` and register the waiter of its handle in one
    /// critical section, then ask JavaScript to tick. Otherwise a notification
    /// that is ready immediately (an eager state read) could be routed to
    /// JavaScript by a tick in between, and the waiter would hang forever.
    pub(crate) fn issue_and_wait(
        inner: &Arc<Mutex<VmInner>>,
        act: impl FnOnce(&mut CoreExplicitRecoveryVM) -> std::result::Result<NotificationHandle, Error>,
    ) -> std::result::Result<oneshot::Receiver<Waited>, Error> {
        let (result, scheduler) = {
            let mut vm = lock(inner);
            let result = act(&mut vm.vm).map(|handle| {
                let (sender, receiver) = oneshot::channel();
                vm.rust_waiters.insert(handle, sender);
                // A result the VM already has (a known state value) reaches
                // the waiter now, without a turn of the JavaScript event loop.
                let _ = vm.route();
                receiver
            });
            let scheduler = Self::wanted(&mut vm);
            (result, scheduler)
        };
        Self::schedule(scheduler);
        result
    }

    /// Fail every read and ack the store waits for, at the end of the attempt.
    /// A cancellation does not do this (see `cancelled` in `src/driver.ts`).
    fn fail_waiters(inner: &Arc<Mutex<VmInner>>) {
        let mut vm = lock(inner);
        for (_, waiter) in vm.rust_waiters.drain() {
            let _ = waiter.send(Err(WaitFailure::Over));
        }
    }

    /// Issue a command whose notification nothing waits for (a write with no ack),
    /// and drop it here rather than pay a call across the addon to drop it there.
    pub(crate) fn issue_and_discard(
        inner: &Arc<Mutex<VmInner>>,
        act: impl FnOnce(&mut CoreExplicitRecoveryVM) -> std::result::Result<NotificationHandle, Error>,
    ) -> std::result::Result<(), Error> {
        let (result, scheduler) = {
            let mut vm = lock(inner);
            let result = act(&mut vm.vm).map(|handle| {
                vm.discarded.insert(handle);
                let _ = vm.route();
            });
            let scheduler = Self::wanted(&mut vm);
            (result, scheduler)
        };
        Self::schedule(scheduler);
        result
    }
}

#[napi]
impl Vm {
    /// Without a bidirectional stream (a request/response transport such as AWS
    /// Lambda), the VM fails the invocation immediately, which pauses it.
    #[napi(constructor)]
    pub fn new(headers: Vec<VmHeader>, bidirectional: bool) -> Result<Self, Code> {
        let headers: Vec<(String, String)> = headers
            .into_iter()
            .map(|header| (header.key, header.value))
            .collect();
        let mut vm = CoreExplicitRecoveryVM::new(headers).map_err(vm_error)?;
        if !bidirectional {
            vm.notify_error(request_response_unsupported());
        }
        Ok(Vm(Arc::new(Mutex::new(VmInner {
            vm,
            rust_waiters: Default::default(),
            discarded: Default::default(),
            for_js: Default::default(),
            scheduler: None,
            asked_to_tick: false,
        }))))
    }

    /// The driver tick, called on the JavaScript thread after Rust acts on the VM.
    #[napi]
    pub fn set_scheduler(&self, scheduler: Function<'_, (), ()>) -> Result<()> {
        let scheduler = scheduler
            .build_threadsafe_function()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        self.lock().scheduler = Some(Arc::new(scheduler));
        Ok(())
    }

    #[napi]
    pub fn get_response_head(&self) -> VmResponseHead {
        let head = self.lock().vm.get_response_head();
        VmResponseHead {
            status_code: head.status_code as u32,
            headers: head.headers.iter().map(Into::into).collect(),
        }
    }

    #[napi]
    pub fn notify_input(&self, buffer: Uint8Array) {
        self.lock().vm.notify_input(Bytes::copy_from_slice(&buffer));
    }

    /// While the handler runs, this shuts the attempt down.
    #[napi]
    pub fn notify_input_closed(&self) {
        self.lock().vm.notify_input_closed();
    }

    /// The response bytes buffered so far. Every tick starts here, so a
    /// requested tick is now running, and the next command asks again.
    #[napi]
    pub fn take_output(&self) -> Buffer {
        let mut vm = self.lock();
        vm.asked_to_tick = false;
        vm.vm.take_output().to_vec().into()
    }

    #[napi]
    pub fn is_ready_to_execute(&self) -> Result<bool, Code> {
        self.lock().vm.is_ready_to_execute().map_err(vm_error)
    }

    #[napi]
    pub fn input(&self) -> Result<VmInput, Code> {
        let input = self.lock().vm.get_input().map_err(vm_error)?;
        Ok(VmInput {
            invocation_id: input.invocation_id,
            key: input.key,
            headers: input.headers.iter().map(Into::into).collect(),
            input: input.input.to_vec().into(),
            scope: input.scope,
            limit_key: input.limit_key,
            idempotency_key: input.idempotency_key,
        })
    }

    /// The next notification for JavaScript, or `null`. Throws once the attempt
    /// is closed ([`Code::ShutDown`] for a shutdown).
    #[napi]
    pub fn take_notification(&self) -> Result<Option<VmNotification>, Code> {
        let mut vm = self.lock();
        vm.route().map_err(vm_error)?;
        Ok(vm
            .for_js
            .pop_front()
            .map(|Notification { handle, value }| notification_to_js(handle.into(), value)))
    }

    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn call(
        &self,
        service: String,
        handler: String,
        buffer: Uint8Array,
        key: Option<String>,
        idempotency_key: Option<String>,
        headers: Option<Vec<VmHeader>>,
        name: Option<String>,
    ) -> Result<VmCallHandle, Code> {
        self.lock()
            .vm
            .cmd_call(
                target(service, handler, key, idempotency_key, headers),
                Bytes::copy_from_slice(&buffer),
                name,
            )
            .map(|handle| VmCallHandle {
                invocation_id: handle.invocation_id_notification_handle.into(),
                result: handle.call_notification_handle.into(),
            })
            .map_err(vm_error)
    }

    /// Returns the handle of the invocation id. `delay` is in milliseconds.
    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn send(
        &self,
        service: String,
        handler: String,
        buffer: Uint8Array,
        key: Option<String>,
        delay: Option<i64>,
        idempotency_key: Option<String>,
        headers: Option<Vec<VmHeader>>,
        name: Option<String>,
    ) -> Result<u32, Code> {
        let execute_at = delay.map(|millis| {
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .expect("duration since the unix epoch cannot fail")
                + Duration::from_millis(millis.max(0) as u64)
        });
        self.lock()
            .vm
            .cmd_send(
                target(service, handler, key, idempotency_key, headers),
                Bytes::copy_from_slice(&buffer),
                execute_at,
                name,
            )
            .map(|handle| handle.invocation_id_notification_handle.into())
            .map_err(vm_error)
    }

    /// Notified immediately: nothing waits for Restate to store it.
    #[napi]
    pub fn cancel_invocation(
        &self,
        invocation_id: String,
        name: Option<String>,
    ) -> Result<u32, Code> {
        self.lock()
            .vm
            .cmd_cancel_invocation(invocation_id, name, false)
            .map(u32::from)
            .map_err(vm_error)
    }

    /// Tells Restate the attempt makes progress, delaying its shutdown.
    #[napi]
    pub fn heartbeat(&self) -> Result<(), Code> {
        self.lock().vm.heartbeat().map_err(vm_error)
    }

    /// Whether the invocation was cancelled, in this attempt or an earlier one.
    #[napi]
    pub fn is_cancelled(&self) -> bool {
        self.lock().vm.is_cancelled()
    }

    /// See [`Vm::fail_waiters`].
    #[napi]
    pub fn end_state_waits(&self) {
        Self::fail_waiters(&self.0);
    }

    /// Release the scheduler, which keeps the driver and this VM alive.
    #[napi]
    pub fn clear_scheduler(&self) {
        self.lock().scheduler = None;
    }

    /// `"starting"`, `"running"` or `"closed"`.
    #[napi]
    pub fn state(&self) -> String {
        match self.lock().vm.state() {
            AttemptState::Starting => "starting",
            AttemptState::Running => "running",
            AttemptState::Closed => "closed",
        }
        .to_owned()
    }

    #[napi]
    pub fn end_success(&self, buffer: Uint8Array) -> Result<(), Code> {
        self.lock()
            .vm
            .end(NonEmptyValue::Success(Bytes::copy_from_slice(&buffer)))
            .map_err(vm_error)
    }

    #[napi]
    pub fn end_failure(&self, failure: VmFailure) -> Result<(), Code> {
        self.lock()
            .vm
            .end(NonEmptyValue::Failure(failure.into()))
            .map_err(vm_error)
    }

    /// Fails the attempt, for example with a retryable error from the handler.
    #[napi]
    pub fn notify_error(
        &self,
        message: String,
        stacktrace: Option<String>,
        delay_override_ms: Option<i64>,
    ) {
        let mut error = Error::new(restate_sdk_shared_core::error::codes::INTERNAL, message);
        if let Some(stacktrace) = stacktrace {
            error = error.with_stacktrace(stacktrace);
        }
        if let Some(delay) = delay_override_ms {
            error =
                error.with_next_retry_delay_override(Duration::from_millis(delay.max(0) as u64));
        }
        self.lock().vm.notify_error(error);
    }
}
