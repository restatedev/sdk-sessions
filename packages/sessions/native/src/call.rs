//! How a call from JavaScript into the addon is answered ([`answer`]): with its
//! value if the first poll on the JavaScript thread finishes it, else with a
//! promise that the runtime settles ([`hand_over`]).
// The parts that need Node.js (`answer`, `hand_over`) are not built for tests,
// which cannot link to it (see `lib.rs`); the logic they use is tested.
#[cfg(not(test))]
use napi::JsDeferred;
use napi::bindgen_prelude::*;
use std::marker::PhantomData;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::Pin;
use std::task::{Context, Poll, Waker};

/// The value of `call` if the first poll finishes it, which saves a task and a
/// thread-safe function; else a promise, as the call continues on the runtime
/// ([`hand_over`]). A ready failure throws; a later one rejects.
#[cfg(not(test))]
pub(crate) fn answer<'env, T>(
    env: &'env Env,
    call: impl Future<Output = Result<T, Code>> + Send + 'static,
) -> Result<Either<T, PromiseRaw<'env, T>>, Code>
where
    T: ToNapiValue + Send + 'static,
{
    let mut call = Box::pin(call);
    match poll_here(call.as_mut()) {
        Poll::Ready(result) => result.map(Either::A),
        Poll::Pending => hand_over(env, call).map(Either::B),
    }
}

/// Poll `call` once, inside the runtime context: an object store read starts
/// its reqwest request here, which takes its connection and timers from the
/// current runtime. A panic becomes the error: unwinding out of a `#[napi]`
/// method aborts the process.
fn poll_here<T, E: Failure>(
    call: Pin<&mut impl Future<Output = std::result::Result<T, E>>>,
) -> Poll<std::result::Result<T, E>> {
    let polled = catch_unwind(AssertUnwindSafe(|| {
        within_runtime_if_available(|| call.poll(&mut Context::from_waker(Waker::noop())))
    }));
    polled.unwrap_or_else(|payload| Poll::Ready(Err(panicked(payload))))
}

/// A promise of the value of `call`, spawned once on the runtime, whose task
/// settles the promise whatever becomes of it ([`finish`]). A call that was
/// polled already ([`answer`]) continues where it stopped. No second task
/// awaits it, as the runtime future-to-promise bridge would add.
#[cfg(not(test))]
pub(crate) fn hand_over<'env, T>(
    env: &'env Env,
    call: impl Future<Output = Result<T, Code>> + Send + 'static,
) -> Result<PromiseRaw<'env, T>, Code>
where
    T: ToNapiValue + Send + 'static,
{
    use napi::JsValue;
    let (deferred, promise) = env.create_deferred::<T, Resolver<T>>().map_err(coded)?;
    let task = finish(call, Settle(Some(deferred), PhantomData));
    // A runtime that cannot take the task panics and drops it, which rejects the promise.
    drop(catch_unwind(AssertUnwindSafe(|| spawn(task))));
    Ok(PromiseRaw::new(env.raw(), promise.raw()))
}

/// Run `call` to its end and settle its promise. A panic rejects it with the message.
async fn finish<T, E: Failure>(
    call: impl Future<Output = std::result::Result<T, E>>,
    mut settle: Settle<T, E, impl Settled<T, E>>,
) {
    use futures::FutureExt;
    let result = match AssertUnwindSafe(call).catch_unwind().await {
        Ok(result) => result,
        Err(payload) => Err(panicked(payload)),
    };
    if let Some(promise) = settle.0.take() {
        match result {
            Ok(value) => promise.resolve(value),
            Err(error) => promise.reject(error),
        }
    }
}

fn panicked<E: Failure>(payload: Box<dyn std::any::Any + Send>) -> E {
    let message = match payload.downcast::<&str>() {
        Ok(message) => (*message).to_owned(),
        Err(payload) => match payload.downcast::<String>() {
            Ok(message) => *message,
            Err(_) => "Panic in async function".to_owned(),
        },
    };
    E::failed(message)
}

/// The error type of the calls, abstract so that the logic can be tested without Node.js.
trait Failure {
    fn failed(message: String) -> Self;
}

#[cfg(not(test))]
impl Failure for Error<Code> {
    fn failed(message: String) -> Self {
        Error::new(Code::Status(Status::GenericFailure), message)
    }
}

/// The `code` of an addon error: a napi status, or a kind that `src/` tells
/// apart by this code, never by the text (which can hold anything).
#[cfg(not(test))]
#[derive(Clone, Copy, Debug)]
pub enum Code {
    Status(Status),
    /// A call a retry would repeat (`sql::Refused`); it may have ended the session.
    Refused,
    /// A database call failed because the attempt is over.
    AttemptOver,
    /// Restate shut the attempt down.
    ShutDown,
}

#[cfg(not(test))]
impl AsRef<str> for Code {
    fn as_ref(&self) -> &str {
        match self {
            Code::Status(status) => status.as_ref(),
            Code::Refused => "Refused",
            Code::AttemptOver => "AttemptOver",
            Code::ShutDown => "AttemptShutDown",
        }
    }
}

/// A napi error, with its status as the code.
#[cfg(not(test))]
pub(crate) fn coded(error: Error) -> Error<Code> {
    Error::new(Code::Status(error.status), error.reason)
}

/// A promise that any thread can settle, once.
trait Settled<T, E>: Send + 'static {
    fn resolve(self, value: T);
    fn reject(self, error: E);
}

/// What a deferred runs on the JavaScript thread to resolve its promise.
#[cfg(not(test))]
type Resolver<T> = Box<dyn FnOnce(Env) -> Result<T> + Send>;

#[cfg(not(test))]
impl<T: ToNapiValue + Send + 'static> Settled<T, Error<Code>> for JsDeferred<T, Resolver<T>> {
    fn resolve(self, value: T) {
        JsDeferred::resolve(self, Box::new(move |_| Ok(value)));
    }

    /// A deferred rejects only with a napi status as code, so the error is built
    /// with its own code on the JavaScript thread.
    fn reject(self, error: Error<Code>) {
        JsDeferred::resolve(
            self,
            Box::new(move |env| Err(Error::from(JsError::from(error).into_unknown(env)))),
        );
    }
}

/// The promise of a handed-over call. A dropped deferred stays pending forever,
/// so this rejects it if the task is dropped first (the runtime shut down).
struct Settle<T, E: Failure, S: Settled<T, E>>(Option<S>, PhantomData<fn() -> (T, E)>);

impl<T, E: Failure, S: Settled<T, E>> Drop for Settle<T, E, S> {
    fn drop(&mut self) {
        if let Some(promise) = self.0.take() {
            promise.reject(E::failed(
                "the call did not finish: the runtime ended".into(),
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    // The calls fail here with a `String` for the error: napi's own `Error`
    // needs Node.js to link against, and nothing under test depends on it.
    use super::*;
    use futures::executor::block_on;
    use std::future::poll_fn;
    use std::sync::{Arc, Mutex};

    type Outcome = std::result::Result<i32, String>;

    impl Failure for String {
        fn failed(message: String) -> Self {
            message
        }
    }

    /// How a call's promise was settled.
    #[derive(Debug, PartialEq)]
    enum Settling {
        Resolved(i32),
        Rejected(String),
    }

    /// A promise that records how it is settled.
    #[derive(Clone, Default)]
    struct Recorder(Arc<Mutex<Vec<Settling>>>);

    impl Recorder {
        fn settle(&self) -> Settle<i32, String, Recorder> {
            Settle(Some(self.clone()), PhantomData)
        }

        fn settled(&self) -> Vec<Settling> {
            std::mem::take(&mut *self.0.lock().unwrap())
        }
    }

    impl Settled<i32, String> for Recorder {
        fn resolve(self, value: i32) {
            self.0.lock().unwrap().push(Settling::Resolved(value));
        }

        fn reject(self, error: String) {
            self.0.lock().unwrap().push(Settling::Rejected(error));
        }
    }

    fn rejected(message: &str) -> Settling {
        Settling::Rejected(message.into())
    }

    const ENDED: &str = "the call did not finish: the runtime ended";

    /// A call that stops once, as one that waits for the store does, and counts its polls.
    fn stopping(polls: Arc<Mutex<u32>>) -> impl Future<Output = Outcome> + Send + 'static {
        let mut stopped = false;
        poll_fn(move |cx| {
            *polls.lock().unwrap() += 1;
            if std::mem::replace(&mut stopped, true) {
                return Poll::Ready(Ok(5));
            }
            cx.waker().wake_by_ref();
            Poll::Pending
        })
    }

    #[test]
    fn a_call_that_is_ready_answers_in_the_first_poll() {
        let mut call = Box::pin(async { Outcome::Ok(7) });
        assert_eq!(poll_here(call.as_mut()), Poll::Ready(Ok(7)));
        let mut call = Box::pin(async { Err::<i32, _>("refused".to_owned()) });
        assert_eq!(poll_here(call.as_mut()), Poll::Ready(Err("refused".into())));
    }

    #[test]
    fn a_panic_in_the_first_poll_is_the_calls_error() {
        // The panic does not unwind out of the poll: it is an error, and the
        // call, dropped by its caller, runs its guards (the engine abandons its
        // session so) as a call dropped part way does.
        struct Guard(Arc<Mutex<bool>>);
        impl Drop for Guard {
            fn drop(&mut self) {
                *self.0.lock().unwrap() = true;
            }
        }
        let dropped = Arc::new(Mutex::new(false));
        let guard = Guard(dropped.clone());
        let mut call = Box::pin(async move {
            let _guard = guard;
            if true {
                panic!("the engine broke");
            }
            Outcome::Ok(1)
        });
        assert_eq!(
            poll_here(call.as_mut()),
            Poll::Ready(Err("the engine broke".into()))
        );
        drop(call);
        assert!(*dropped.lock().unwrap());

        let mut call = Box::pin(async { panic!("{}", String::from("a formatted message")) });
        assert_eq!(
            poll_here::<i32, String>(call.as_mut()),
            Poll::Ready(Err("a formatted message".into()))
        );
        let mut call = Box::pin(async { std::panic::panic_any(5_u8) });
        assert_eq!(
            poll_here::<i32, String>(call.as_mut()),
            Poll::Ready(Err("Panic in async function".into()))
        );
    }

    #[test]
    fn a_call_that_stopped_continues_where_it_stopped_once_handed_over() {
        let polls = Arc::new(Mutex::new(0));
        let mut call = Box::pin(stopping(polls.clone()));
        assert!(poll_here(call.as_mut()).is_pending());
        let promise = Recorder::default();
        block_on(finish(call, promise.settle()));
        // Polled again, not started over, and its promise settled once.
        assert_eq!(*polls.lock().unwrap(), 2);
        assert_eq!(promise.settled(), [Settling::Resolved(5)]);
    }

    #[test]
    fn a_handed_over_call_resolves_or_rejects_its_promise() {
        let promise = Recorder::default();
        block_on(finish(async { Outcome::Ok(3) }, promise.settle()));
        assert_eq!(promise.settled(), [Settling::Resolved(3)]);
        block_on(finish(
            async { Outcome::Err("refused".into()) },
            promise.settle(),
        ));
        assert_eq!(promise.settled(), [rejected("refused")]);
    }

    #[test]
    fn a_handed_over_call_that_panics_rejects_its_promise_with_the_message() {
        let promise = Recorder::default();
        block_on(finish(
            async {
                if true {
                    panic!("the engine broke");
                }
                Outcome::Ok(1)
            },
            promise.settle(),
        ));
        assert_eq!(promise.settled(), [rejected("the engine broke")]);
    }

    #[test]
    fn a_task_dropped_without_a_result_rejects_its_promise() {
        // Never run: the runtime took the task and dropped it as it shut down.
        let promise = Recorder::default();
        drop(finish(async { Outcome::Ok(1) }, promise.settle()));
        assert_eq!(promise.settled(), [rejected(ENDED)]);

        // Dropped part way.
        let mut task = Box::pin(finish(stopping(Default::default()), promise.settle()));
        assert!(
            task.as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
        drop(task);
        assert_eq!(promise.settled(), [rejected(ENDED)]);

        // One that settled its promise does not reject it again as it is dropped.
        block_on(finish(async { Outcome::Ok(2) }, promise.settle()));
        assert_eq!(promise.settled(), [Settling::Resolved(2)]);
    }
}
