//! The Node.js addon of @restatedev/sessions: a SQLite-compatible database
//! kept in the Restate state of an object, and the explicit recovery VM. The
//! storage and SQL live in `restate_sdk_shared_core` (modules `state` and
//! `sql`, feature `sql`); this crate is the napi bindings around them.
// `node` and `vm` call Node-API, which a test binary cannot link to, so they
// are not built for tests.
mod call;
#[cfg(not(test))]
mod node;
#[cfg(not(test))]
mod vm;
