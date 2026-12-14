"""Puffle-scoped Browser Harness helpers.

browser_harness.helpers splices every public name in this module into the
globals model scripts run against (see _load_agent_helpers in helpers.py).
Names defined here extend or replace the stock helpers; keep every signature
backward compatible.
"""

import ast as _ast
import json as _json
import shutil as _shutil
import sys as _sys
import time as _time
from pathlib import Path as _Path
from urllib.parse import unquote as _unquote

from browser_harness.helpers import (
    DEFAULT_IPC_RESPONSE_TIMEOUT_SECONDS,
    _IPCResponseTimeout,
    _is_illegal_return_error,
    _runtime_value,
    _wrap_js_function,
    cdp as _cdp,
    current_tab as _current_tab,
    new_tab as _new_tab,
    wait_for_load as _wait_for_load,
)


_stock_capture_screenshot = getattr(_sys.modules["browser_harness.helpers"], "capture_screenshot", None)
_ad_filtered_targets = set()
# Ad-heavy pages froze the shared browser, so the filter is on unless a script turns it off.
_ad_filter_enabled = True


def set_ad_filter(enabled=True):
    """Turn Chrome's ad filter on or off for the tabs this script uses next.

    It is on by default. Turn it off only for a site the filter breaks, or when
    the filter cannot be enabled. The setting lasts for this script only.
    """
    global _ad_filter_enabled
    _ad_filter_enabled = bool(enabled)
    _ad_filtered_targets.clear()
    return _ad_filter_enabled


def _prepare_document_filter(target, session_id=None):
    # Activation is chosen before navigation, including a link click or page JS.
    # Keep it on for every page this script uses, not only goto_url(). Chrome
    # clears the override when this call's daemon disconnects.
    _cdp("Page.enable", session_id=session_id)
    try:
        _cdp("Page.setAdBlockingEnabled", session_id=session_id, enabled=_ad_filter_enabled)
    except Exception as error:
        if _ad_filter_enabled:
            raise RuntimeError(
                f"Chrome's ad filter could not be enabled on this tab ({error}), so the command was not sent. "
                "To continue without the filter, call set_ad_filter(False) at the start of the script."
            ) from error
    _ad_filtered_targets.add(target)

def capture_screenshot(*args, **kwargs):
    tab = _current_tab()
    url = str(tab.get("url", ""))
    neutral = url in ("about:blank", "chrome://newtab/", "chrome://new-tab-page/")
    neutral = neutral or (url.startswith("data:text/html") and "<title>New tab | Puffle</title>" in _unquote(url))
    if neutral:
        _Path("evidence.png").unlink(missing_ok=True)
        print("Screenshot omitted: the browser is on its blank start page. Open the website before capturing evidence.", file=_sys.stderr)
        return None
    target = tab.get("targetId")
    if not isinstance(target, str) or not target:
        raise RuntimeError("The current tab has no target identity; inspect the owned tabs first.")
    activate_tab(target)
    path = _stock_capture_screenshot(*args, **kwargs)
    if _Path(path).resolve() != _Path("evidence.png").resolve():
        _shutil.copyfile(path, "evidence.png")
    return path


def cdp(method, session_id=None, _response_timeout=DEFAULT_IPC_RESPONSE_TIMEOUT_SECONDS, **params):
    """Preserve raw CDP while binding implicit target metadata to this tab."""
    if session_id is None and method.startswith("Input."):
        target = _current_tab().get("targetId")
        if not isinstance(target, str) or not target:
            raise RuntimeError("The current tab has no target identity; inspect the owned tabs first.")
        # Attaching a saved tab does not foreground it. Chrome can acknowledge
        # background native input only after our IPC deadline. Activate this
        # exact owned tab before dispatch, without retrying uncertain input.
        activate_tab(target)
    if method == "Target.getTargetInfo" and session_id is None and "targetId" not in params:
        target = _current_tab().get("targetId")
        if not isinstance(target, str) or not target:
            raise RuntimeError("The current tab has no target identity; inspect the owned tabs first.")
        params["targetId"] = target
    try:
        if session_id is None and (method.startswith("Input.") or method in (
                "Runtime.evaluate", "Runtime.callFunctionOn", "Page.navigate", "Page.reload", "Page.navigateToHistoryEntry")):
            target = _current_tab().get("targetId")
            if target not in _ad_filtered_targets:
                _prepare_document_filter(target)
        return _cdp(method, session_id=session_id, _response_timeout=_response_timeout, **params)
    except RuntimeError as error:
        detail = error.args[0] if error.args else None
        # The pinned daemon serializes the CDP error dict with str(error).
        if isinstance(detail, str) and len(detail) <= 4096:
            try:
                detail = _ast.literal_eval(detail)
            except (ValueError, SyntaxError):
                detail = None
        data = detail.get("data") if isinstance(detail, dict) else None
        if (session_id is not None or not isinstance(detail, dict) or detail.get("code") != -32001
                or not isinstance(data, dict) or data.get("dispatched") is not False):
            raise
        target = _current_tab().get("targetId")
        if not isinstance(target, str) or not target or target != data.get("targetId"):
            raise
        # The isolation filter proved this one command was never forwarded.
        # Reattach this exact owned target; never pick the first available tab,
        # retry a timeout, or replay an entire script that may have changed state.
        replacement = _cdp("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
        _sys.modules["browser_harness.helpers"]._send({
            "meta": "set_session", "session_id": replacement, "target_id": target,
        })
        _prepare_document_filter(target, replacement)
        return _cdp(method, session_id=replacement, _response_timeout=_response_timeout, **params)


def _navigate(url, target):
    try:
        return cdp("Page.navigate", url=url, _response_timeout=15.0)
    except _IPCResponseTimeout:
        raise _IPCResponseTimeout(
            f"Navigation response timed out for owned target {target!r}; navigation was not cancelled. "
            "Inspect this target with a fresh observation; do not repeat navigation."
        ) from None


def goto_url(url):
    """Navigate once, preserving the current target if the response is lost."""
    return _navigate(url, _current_tab().get("targetId"))


def page_info():
    """Retry a timed-out read-only page observation once, without page actions."""
    try:
        return _page_info()
    except _IPCResponseTimeout:
        return _page_info()


def _page_info():
    """Read viewport metadata even while navigation replaces the document.

    A missing root is a loading observation, not a failed browser action.
    Never repeat the preceding navigation or replace unknown sizes with zero.
    """
    dialog = _sys.modules["browser_harness.helpers"]._send({"meta": "pending_dialog"}).get("dialog")
    if dialog:
        return {"dialog": dialog}
    expression = """JSON.stringify((() => {
        const root = document.documentElement;
        return {url: location.href, title: document.title,
            w: innerWidth, h: innerHeight, sx: scrollX, sy: scrollY,
            pw: root?.scrollWidth ?? null, ph: root?.scrollHeight ?? null,
            ...(root ? {} : {loading: true})};
    })())"""
    return _json.loads(_evaluate(expression, None, True, DEFAULT_IPC_RESPONSE_TIMEOUT_SECONDS))




def require_existing_daemon(name=None):
    """Verify the selected daemon without starting or discovering another one."""
    from browser_harness import _ipc
    from browser_harness.admin import NAME as _name, daemon_alive as _daemon_alive

    daemon_name = name or _name
    if not _daemon_alive(daemon_name):
        raise RuntimeError(f"required daemon {daemon_name!r} is not running")
    try:
        client, token = _ipc.connect(daemon_name, timeout=DEFAULT_IPC_RESPONSE_TIMEOUT_SECONDS)
        try:
            response = _ipc.request(client, token, {"method": "Target.getTargets", "params": {}})
        finally:
            client.close()
    except Exception as error:
        raise RuntimeError(f"required daemon {daemon_name!r} is unhealthy: {error}") from error
    if not isinstance(response, dict) or "result" not in response:
        raise RuntimeError(f"required daemon {daemon_name!r} failed its CDP health check")


def activate_tab(target):
    """Foreground a target only when a fresh read does not show it visible."""
    target_id = _sys.modules["browser_harness.helpers"]._target_id(target)
    try:
        if (_current_tab().get("targetId") == target_id
                and _evaluate("document.visibilityState", None, True,
                              DEFAULT_IPC_RESPONSE_TIMEOUT_SECONDS) == "visible"):
            return target_id
    except (TimeoutError, RuntimeError):
        # An unavailable observation cannot prove focus; send the requested command once.
        pass
    cdp("Target.activateTarget", targetId=target_id)
    return target_id


def new_tab(url="about:blank"):
    """Create or attach a tab and wait for its initial document to load.

    Navigation is sent once. A timed-out load may still be running, so it
    must be inspected with a new observation rather than repeated.
    """
    # Stock new_tab(url) catches a navigation failure when reusing a blank tab
    # and silently sends it again in another tab. Create only, then send once.
    target = _new_tab("about:blank")
    if url != "about:blank":
        cdp("Target.activateTarget", targetId=target)
        _navigate(url, target)
    if url != "about:blank" and not wait_for_load(timeout=15.0):
        print(
            "new_tab document is still loading after 15s; navigation was not cancelled. "
            "Inspect the returned target before acting; do not repeat new_tab().",
            file=_sys.stderr,
        )
    return target


class JSTimeoutError(TimeoutError):
    """An execution deadline or an uncertain response ended this request."""


def _evaluate(expression, session_id, await_promise, timeout):
    try:
        response = cdp(
            "Runtime.evaluate",
            session_id=session_id,
            expression=expression,
            returnByValue=True,
            awaitPromise=await_promise,
            timeout=max(1, int(timeout * 1000)),
            _response_timeout=timeout,
        )
    except RuntimeError as error:
        detail = error.args[0] if error.args else None
        if isinstance(detail, str) and len(detail) <= 4096:
            try:
                detail = _ast.literal_eval(detail)
            except (ValueError, SyntaxError):
                pass
        terminated = isinstance(detail, dict) and detail.get("code") == -32000 and detail.get("message") == "Execution was terminated"
        if terminated or detail in ("Execution was terminated", "Runtime.evaluate: Execution was terminated"):
            raise JSTimeoutError(
                f"page execution exceeded {timeout:g}s and was stopped. "
                "Earlier actions may already have completed; make a fresh read-only observation "
                "and do not repeat an action that may have changed the site. "
                "A read may be retried with a larger timeout."
            ) from None
        raise
    return _runtime_value(response, expression)


def _timeout_note(seconds):
    try:
        info = page_info()
    except Exception:
        info = None
    page = f" Current page: {info!r}." if info else ""
    return (
        f"request timed out after {seconds:g}s waiting for the page to respond; "
        "its completion was not confirmed. Earlier actions may already have completed, "
        "and asynchronous work may still be running. Make a fresh read-only observation "
        "and do not repeat an action that may have changed the site. "
        "To retry a read, pass timeout=<seconds> to wait longer, or start the work with js_start() "
        "and read its state later with js_poll()." + page
    )


def js(expression, target_id=None, await_promise=True, timeout=None):
    """Run JS in the attached tab (default) or inside an iframe target (via iframe_target()).

    Same contract as the stock helper, plus:
    - await_promise=False returns as soon as the expression produces a Promise
      rather than waiting for it to settle; the Promise keeps running in the
      page. js_start()/js_poll() are usually the better tools for that.
    - timeout=<seconds> bounds synchronous page execution and the response
      window (default 5s). A JSTimeoutError never proves earlier effects were
      undone. Asynchronous work can outlive the request; observe before acting.
    """
    seconds = DEFAULT_IPC_RESPONSE_TIMEOUT_SECONDS if timeout is None else float(timeout)
    sid = cdp("Target.attachToTarget", targetId=target_id, flatten=True)["sessionId"] if target_id else None
    try:
        return _evaluate(expression, sid, await_promise, seconds)
    except _IPCResponseTimeout:
        raise JSTimeoutError(_timeout_note(seconds)) from None
    except RuntimeError as error:
        if not _is_illegal_return_error(error):
            raise
    try:
        return _evaluate(_wrap_js_function(expression), sid, await_promise, seconds)
    except _IPCResponseTimeout:
        raise JSTimeoutError(_timeout_note(seconds)) from None


def wait_for_load(timeout=15.0):
    """Use the remaining load budget after a readiness read times out.

    Only document.readyState is read again. Navigation and preceding inputs
    are never repeated, and an exhausted load budget still returns False.
    """
    deadline = _time.monotonic() + float(timeout)
    try:
        return _wait_for_load(timeout=timeout)
    except (JSTimeoutError, _IPCResponseTimeout):
        pass
    while True:
        remaining = deadline - _time.monotonic()
        if remaining <= 0:
            return False
        try:
            if js("document.readyState", timeout=min(DEFAULT_IPC_RESPONSE_TIMEOUT_SECONDS, remaining)) == "complete":
                return True
        except (JSTimeoutError, _IPCResponseTimeout):
            pass
        remaining = deadline - _time.monotonic()
        if remaining > 0:
            _time.sleep(min(.3, remaining))


def js_start(name, expression, target_id=None):
    """Evaluate `expression` in the page as a named job and return immediately.

    Returns {"state": "done", "result": ...} when the expression produces a
    plain value, {"state": "running"} when it produces a Promise (the Promise
    keeps resolving in the page after this call ends), or {"state": "error",
    "error": ...} when evaluating it raised. Poll the job later with
    js_poll(name); remove it with js_clear(name). `expression` may be a plain
    expression, a function literal (invoked once, so `async () => {...}` runs
    the body; a bare reference like `window.location.reload` is stored, not
    called), or a function body.
    """
    program = (
        "(()=>{"
        "const J=(window.__bh_jobs=window.__bh_jobs||{});"
        "const n=" + _json.dumps(name) + ";"
        "const src=" + _json.dumps(expression) + ";"
        "const expr=src.trim().replace(/;+$/,'');"
        "let f;"
        "try{f=new Function('return('+expr+')')}catch(e){f=new Function(src)}"
        "let r;"
        "try{r=f();if(typeof r==='function'&&/=>|(?:^|[^\\w$])function[^\\w$]/.test(expr))r=r()}catch(e){const m=String(e&&(e.stack||e));J[n]={state:'error',error:m};return{state:'error',error:m}}"
        "const j=J[n]={state:'running',result:undefined,error:null};"
        "if(r&&typeof r.then==='function'){"
        "r.then(v=>{j.state='done';j.result=v},e=>{j.state='error';j.error=String(e&&(e.stack||e))});"
        "return{state:'running'}}"
        "j.state='done';j.result=r;"
        "let pv;"
        "try{pv=String(typeof r==='function'?r:JSON.stringify(r)).slice(0,2000)}catch(e){pv=String(r).slice(0,2000)}"
        "return{state:'done',result:pv}"
        "})()"
    )
    return js(program, target_id=target_id)


def js_poll(name, target_id=None):
    """Return the tracked state of a js_start() job, or None when it does not exist.

    {"state": "running" | "done" | "error", "result": ..., "error": ...}.
    Results larger than 4000 serialized characters come back as a truncated
    preview string with result_truncated=True.
    """
    raw = js(
        "(()=>{const j=(window.__bh_jobs||{})[" + _json.dumps(name) + "];"
        "if(!j)return null;"
        "const out={state:j.state,error:j.error};"
        "if(j.result!==undefined){"
        "let s;"
        "try{s=JSON.stringify(j.result)}catch(e){s=undefined}"
        "if(s===undefined){try{s=String(j.result)}catch(e){s='<unserializable>'}}"
        "if(s.length>4000){out.result=s.slice(0,4000);out.result_truncated=true}"
        "else{try{out.result=JSON.parse(s)}catch(e){out.result=s}}"
        "}"
        "return JSON.stringify(out)})()",
        target_id=target_id,
    )
    if raw is None:
        return None
    try:
        return _json.loads(raw)
    except (TypeError, ValueError):
        return {"state": "unknown", "raw": raw}


def js_clear(name=None, target_id=None):
    """Delete one js_start() job by name, or every job when name is None."""
    if name is None:
        return js("window.__bh_jobs={};true", target_id=target_id)
    return js("delete (window.__bh_jobs||{})[" + _json.dumps(name) + "]", target_id=target_id)
