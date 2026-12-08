//! Whether the event loop, about to wait, can be woken by anything but
//! timers: no handle the project opened is active, no request is under
//! way, nothing was sent to an async handle, and V8 has no work running
//! that will post a task, as an asynchronous WebAssembly compilation does
//! with no trace in libuv. Where that holds, the runner is asked to look at
//! the timers (see `quiet` in `src/runtime/runner.ts`).

use std::collections::HashSet;
use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};

use napi::bindgen_prelude::*;
use napi::{JsValue, sys};
use napi_derive::napi;

unsafe extern "C" {
    fn uv_default_loop() -> *mut c_void;
    fn uv_walk(event_loop: *mut c_void, walk: extern "C" fn(*mut c_void, *mut c_void), arg: *mut c_void);
    fn uv_is_active(handle: *const c_void) -> libc::c_int;
    fn uv_is_closing(handle: *const c_void) -> libc::c_int;
    fn uv_handle_get_type(handle: *const c_void) -> libc::c_int;
    fn uv_handle_size(kind: libc::c_int) -> libc::size_t;
    fn uv_timer_get_due_in(handle: *const c_void) -> u64;
    fn uv_now(event_loop: *const c_void) -> u64;
    fn uv_backend_timeout(event_loop: *const c_void) -> libc::c_int;
}

// `uv_handle_type` in `uv.h`.
const UV_ASYNC: libc::c_int = 1;
const UV_CHECK: libc::c_int = 2;
const UV_PREPARE: libc::c_int = 9;
const UV_TIMER: libc::c_int = 13;
/// Where `pending` is in `uv_async_t` on Unix with 64-bit pointers: 96
/// bytes of handle fields, the callback and a queue. A send from any thread
/// sets it, and the loop does not sleep past it.
const ASYNC_PENDING: usize = 120;

/// `v8::Isolate::GetCurrent` and `v8::Isolate::HasPendingBackgroundTasks`, as the node binary exports them.
const GET_CURRENT: &std::ffi::CStr = c"_ZN2v87Isolate10GetCurrentEv";
const HAS_PENDING_BACKGROUND_TASKS: &std::ffi::CStr = c"_ZN2v87Isolate25HasPendingBackgroundTasksEv";

struct Quiet {
    env: sys::napi_env,
    on_quiet: sys::napi_ref,
    /// The handles that were there before the project's code ran, and this tool's own.
    known: HashSet<usize>,
    marked: Option<HashSet<usize>>,
    /// Node's one handle for all of its timers; the runner reads those itself.
    timers: usize,
    current: unsafe extern "C" fn() -> *mut c_void,
    background: unsafe extern "C" fn(*mut c_void) -> bool,
}

static QUIET: AtomicPtr<Quiet> = AtomicPtr::new(ptr::null_mut());
static ARMED: AtomicBool = AtomicBool::new(false);

fn handles() -> Vec<usize> {
    extern "C" fn add(handle: *mut c_void, arg: *mut c_void) {
        // SAFETY: `arg` is the vector below, for the length of the walk.
        unsafe { (*(arg as *mut Vec<usize>)).push(handle as usize) };
    }
    let mut all: Vec<usize> = Vec::new();
    // SAFETY: the default loop, on the thread that runs it.
    unsafe { uv_walk(uv_default_loop(), add, (&raw mut all).cast()) };
    all
}

/// Starts watching, before the project's code runs: every handle the loop
/// holds now is known, and Node's timer handle is the one timer due within
/// a millisecond, which the caller has just set one for. `on_quiet(loopNow,
/// otherTimerDueIn)` is called, while armed, each time the loop is about to
/// wait with nothing but timers to wake it; the second is how long until
/// the first libuv timer other than Node's is due, or -1. Answers whether
/// this process can tell, which needs V8's answer on its background work.
#[napi]
pub fn quiet_start(env: Env, on_quiet: Unknown) -> bool {
    // SAFETY: a query of a constant.
    if unsafe { uv_handle_size(UV_ASYNC) } != ASYNC_PENDING + 8 {
        return false;
    }
    // A worker thread's call would leave its env to be called from the main
    // thread's loop, which V8 ends the process for: the preload runs in the
    // runner's watchdog thread too, where it now and then caught a timer of
    // the main loop due within the millisecond.
    let mut env_loop = ptr::null_mut();
    // SAFETY: the loop of the calling env, compared with the default loop by address.
    if unsafe { sys::napi_get_uv_event_loop(env.raw(), &mut env_loop) } != sys::Status::napi_ok
        || env_loop.cast::<c_void>() != unsafe { uv_default_loop() }
        || !QUIET.load(Ordering::Acquire).is_null()
    {
        return false;
    }
    // SAFETY: look-ups of symbols in the running process.
    let (current, background) = unsafe {
        (libc::dlsym(libc::RTLD_DEFAULT, GET_CURRENT.as_ptr()), libc::dlsym(libc::RTLD_DEFAULT, HAS_PENDING_BACKGROUND_TASKS.as_ptr()))
    };
    if current.is_null() || background.is_null() {
        return false;
    }
    let all = handles();
    let due: Vec<usize> = all
        .iter()
        .copied()
        // SAFETY: handles the loop holds, on its thread.
        .filter(|&handle| unsafe {
            let handle = handle as *const c_void;
            uv_handle_get_type(handle) == UV_TIMER && uv_is_active(handle) != 0 && uv_timer_get_due_in(handle) <= 1
        })
        .collect();
    if due.len() != 1 {
        return false;
    }
    let mut on_quiet_ref = ptr::null_mut();
    // SAFETY: a value of this call, made into a reference that is never deleted.
    if unsafe { sys::napi_create_reference(env.raw(), on_quiet.value().value, 1, &mut on_quiet_ref) } != sys::Status::napi_ok {
        return false;
    }
    let state = Quiet {
        env: env.raw(),
        on_quiet: on_quiet_ref,
        known: all.into_iter().collect(),
        marked: None,
        timers: due[0],
        // SAFETY: the symbols are these functions; `HasPendingBackgroundTasks` is a member taking the isolate first.
        current: unsafe { std::mem::transmute::<*mut c_void, unsafe extern "C" fn() -> *mut c_void>(current) },
        background: unsafe { std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*mut c_void) -> bool>(background) },
    };
    QUIET.store(Box::into_raw(Box::new(state)), Ordering::Release);
    true
}

/// Notes the handles the loop holds now, for `quiet_own`.
#[napi]
pub fn quiet_mark() {
    let q = QUIET.load(Ordering::Acquire);
    if !q.is_null() {
        // SAFETY: only the loop's thread touches the state.
        unsafe { (*q).marked = Some(handles().into_iter().collect()) };
    }
}

/// Counts the handles made since `quiet_mark` as this tool's own.
#[napi]
pub fn quiet_own() {
    let q = QUIET.load(Ordering::Acquire);
    if q.is_null() {
        return;
    }
    // SAFETY: as above.
    unsafe {
        let marked = (*q).marked.take().unwrap_or_default();
        for handle in handles() {
            if !marked.contains(&handle) {
                (*q).known.insert(handle);
            }
        }
    }
}

/// Whether `on_quiet` is to be asked.
#[napi]
pub fn quiet_arm(on: bool) {
    ARMED.store(on && !QUIET.load(Ordering::Acquire).is_null(), Ordering::Relaxed);
}

/// The event loop's time, as Node's timers count it before their base is taken off.
#[napi]
pub fn quiet_loop_now() -> f64 {
    // SAFETY: the default loop, on its thread.
    unsafe { uv_now(uv_default_loop()) as f64 }
}

struct Walk {
    known: *const HashSet<usize>,
    timers: usize,
    other_due: Option<u64>,
    busy: bool,
}

extern "C" fn visit(handle: *mut c_void, arg: *mut c_void) {
    // SAFETY: `arg` is the `Walk` of `before`, the handle one libuv holds.
    unsafe {
        let walk = &mut *(arg as *mut Walk);
        if walk.busy || uv_is_closing(handle) != 0 || uv_is_active(handle) == 0 {
            return;
        }
        let known = (*walk.known).contains(&(handle as usize));
        match uv_handle_get_type(handle) {
            UV_TIMER => {
                if handle as usize != walk.timers {
                    let due = uv_timer_get_due_in(handle);
                    walk.other_due = Some(walk.other_due.map_or(due, |min| min.min(due)));
                }
            }
            UV_PREPARE | UV_CHECK => {}
            UV_ASYNC => walk.busy = !known || *((handle as *const u8).add(ASYNC_PENDING) as *const libc::c_int) != 0,
            _ => walk.busy = !known,
        }
    }
}

/// Right before the loop waits, from the addon's prepare handle.
pub fn before() {
    if !ARMED.load(Ordering::Relaxed) {
        return;
    }
    let q = QUIET.load(Ordering::Acquire);
    if q.is_null() {
        return;
    }
    // SAFETY: the state and the loop are only touched on the loop's thread;
    // the function is called with no borrow of the state held.
    unsafe {
        let event_loop = uv_default_loop();
        // 0 where an immediate is due, a callback is pending or a handle is closing.
        if uv_backend_timeout(event_loop) == 0 || crate::requests() > 0 || ((*q).background)(((*q).current)()) {
            return;
        }
        let mut walk = Walk { known: &raw const (*q).known, timers: (*q).timers, other_due: None, busy: false };
        uv_walk(event_loop, visit, (&raw mut walk).cast());
        if walk.busy {
            return;
        }
        let env = (*q).env;
        let mut scope = ptr::null_mut();
        sys::napi_open_handle_scope(env, &mut scope);
        let mut function = ptr::null_mut();
        sys::napi_get_reference_value(env, (*q).on_quiet, &mut function);
        let mut receiver = ptr::null_mut();
        sys::napi_get_undefined(env, &mut receiver);
        let mut argv = [ptr::null_mut(); 2];
        sys::napi_create_double(env, uv_now(event_loop) as f64, &mut argv[0]);
        sys::napi_create_double(env, walk.other_due.map_or(-1.0, |due| due as f64), &mut argv[1]);
        let mut result = ptr::null_mut();
        if sys::napi_call_function(env, receiver, function, argv.len(), argv.as_ptr(), &mut result) != sys::Status::napi_ok {
            // What threw is this tool's own fault; it is not to throw again at every turn.
            let mut exception = ptr::null_mut();
            sys::napi_get_and_clear_last_exception(env, &mut exception);
            ARMED.store(false, Ordering::Relaxed);
            QUIET.store(ptr::null_mut(), Ordering::Release);
        }
        sys::napi_close_handle_scope(env, scope);
    }
}
