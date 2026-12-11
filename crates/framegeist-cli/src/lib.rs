//! framegeist-cli library surface (FG-②): the batch rendering loop lives
//! here so the `framegeist` binary and the integration tests share one
//! implementation — fonts cold-started once per batch, per-photo failure
//! isolation.

pub mod batch;
